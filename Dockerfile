# Dockerfile — builds the connector for a VPS.
#
# Two stages: the builder compiles TypeScript, the runner carries only what is
# needed to execute. Keeping the TypeScript compiler and dev dependencies out
# of the final image makes it smaller and reduces what an attacker could use if
# they ever got inside it.
#
# WHY -slim AND NOT alpine
#
# better-sqlite3 is a native module. It ships prebuilt binaries for glibc
# systems (Debian, which -slim is) but not for musl (Alpine), where npm would
# have to compile it from source — meaning python3, make and g++ in the image
# and a much slower build. Debian slim is the pragmatic choice.

# ---------------------------------------------------------------------------
# Stage 1 — build
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

# Labelled so deploy-time cleanup can target THIS project's old images only.
# The VPS is shared with a dozen other services; an unscoped prune would
# delete their leftovers too.
LABEL app="shopify-etsy-connector"

WORKDIR /app

# Copy manifests first. Docker caches layers, so dependencies are only
# reinstalled when these two files change — not on every source edit.
COPY package.json package-lock.json ./

# `npm ci` installs exactly the lockfile, unlike `npm install` which may
# resolve newer versions. A deploy should build the same tree every time.
#
# --ignore-scripts is load-bearing, not a shortcut. better-sqlite3's install
# script is `node-gyp rebuild`, which compiles SQLite from source and therefore
# wants Python, make and g++ — none of which exist in a -slim image. But the
# package already SHIPS prebuilt binaries in prebuilds/ (linux-x64, linux-arm64
# and others), and that is what it loads at runtime. Compiling would produce a
# binary identical in purpose to one already in the tarball, at the cost of a
# much larger image and a far slower build.
#
# This is also exactly how it runs on a developer Mac, where npm's install
# script gate blocks the same rebuild and the prebuild is used instead.
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src

# Compiles to dist/ AND copies schema.sql, which tsc does not handle — without
# that copy the server crashes on boot looking for its migrations.
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2 — run
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runner
LABEL app="shopify-etsy-connector"

# Production defaults. NODE_ENV also switches server.ts to raw JSON logging,
# which is what a host's log collector wants.
ENV NODE_ENV=production

# Bind to all interfaces INSIDE the container. The default of 127.0.0.1 is
# right on a laptop but would make the server unreachable from outside the
# container, which looks exactly like a crash while the process runs happily.
ENV HOST=0.0.0.0
ENV PORT=3000

# The database lives on a mounted volume, NOT in the image. An image is
# replaced on every deploy; anything inside it is destroyed. sync_log and
# events cannot be reconstructed from the channels, so this path must point at
# persistent storage.
ENV DATABASE_PATH=/data/connector.db

WORKDIR /app

COPY package.json package-lock.json ./

# Production dependencies only — no TypeScript, no tsx. Same --ignore-scripts
# reasoning as the builder stage.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Prove the native module actually loads before shipping the image.
#
# Skipping install scripts means trusting that a prebuilt binary exists for
# this platform. If it ever does not, the failure would otherwise appear at
# runtime — a container that starts, passes deploy, and then dies on the first
# database call. This turns that into a build failure, which is much cheaper.
RUN node --input-type=module -e "\
  import Database from 'better-sqlite3'; \
  const db = new Database(':memory:'); \
  const { v } = db.prepare('SELECT sqlite_version() AS v').get(); \
  console.log('better-sqlite3 loads correctly, SQLite ' + v);"

COPY --from=builder /app/dist ./dist

# Run as the unprivileged user the base image already provides, rather than
# root. If the process is ever compromised, this limits what it can touch.
RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 3000

# The container is unhealthy if /health stops answering, which lets Docker
# restart it without you noticing the outage first.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
