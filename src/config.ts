/**
 * config.ts — the single place that reads process.env.
 *
 * Why centralise it: if `process.env.SYNC_ENABLED` is read in fifteen files,
 * then fifteen files can each get the truthiness check subtly wrong. Read it
 * once, validate it once, export a typed object, and the rest of the codebase
 * never touches process.env again.
 *
 * Phase 0 note: this deliberately does NOT throw when Shopify/Etsy credentials
 * are missing. You don't have them yet, and the server should still boot so you
 * can hit /health. Instead we expose `missingCredentials()`, and the scripts
 * that actually call an API (Phase 1 onward) call `requireCredentials()` to
 * fail loudly at that point.
 */

import { config as loadDotenvFile } from 'dotenv'
import { resolve } from 'node:path'

// Reads .env from the project root and copies its keys into process.env.
// Values already set in the real environment win — that's how a deployed host
// (Phase 7) overrides the file without you editing anything.
loadDotenvFile()

/** Read a string var, falling back to a default when unset or empty. */
function str(name: string, fallback: string): string {
  const raw = process.env[name]
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim()
}

/** Read a var with no sensible default; empty string means "not configured". */
function optional(name: string): string {
  return (process.env[name] ?? '').trim()
}

/**
 * Read a boolean, failing CLOSED.
 *
 * Only the literal "true" (any casing) is true. "TRUE" works; "1", "yes",
 * "tru", and a missing value are all false. For a kill switch this asymmetry
 * is the whole point — a typo must never enable writes to a live shop.
 */
function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  return raw.trim().toLowerCase() === 'true'
}

/** Read an integer, throwing on garbage rather than silently becoming NaN. */
function int(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) {
    throw new Error(`Env var ${name} must be an integer, got: ${JSON.stringify(raw)}`)
  }
  return parsed
}

/** Strip a scheme and trailing slash so "https://x.myshopify.com/" -> "x.myshopify.com". */
function normaliseShopDomain(value: string): string {
  return value.replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

export const config = {
  /**
   * THE KILL SWITCH. Every channel writer must check this before calling any
   * write API. False = shadow mode = log the intent, send nothing.
   */
  syncEnabled: bool('SYNC_ENABLED', false),

  shopify: {
    store: normaliseShopDomain(optional('SHOPIFY_STORE')),
    token: optional('SHOPIFY_TOKEN'),
    /** Pin the Admin API version explicitly — Shopify deprecates quarterly. */
    apiVersion: str('SHOPIFY_API_VERSION', '2026-04'),

    /**
     * Which location the connector owns.
     *
     * Shopify holds inventory PER LOCATION, so every write needs this id
     * alongside the inventory_item_id. Reading it from the API needs the
     * read_locations scope; if your token lacks it, get the number by hand
     * from Settings > Locations > click the location — it is the last part of
     * the URL. The value never changes, so configuring it once is fine.
     */
    locationId: optional('SHOPIFY_LOCATION_ID'),

    /**
     * App credentials, from the Dev Dashboard app's Configuration page.
     *
     * Shopify removed legacy store-level custom apps, so a token now comes
     * only from the OAuth flow — which needs these two. apiKey is the public
     * client id; apiSecret is the confidential half.
     *
     * apiSecret has a SECOND job in Phase 3: Shopify signs every webhook with
     * it (X-Shopify-Hmac-Sha256). Verifying that signature is what stops
     * anyone who discovers your webhook URL from posting fake orders.
     */
    apiKey: optional('SHOPIFY_API_KEY'),
    apiSecret: optional('SHOPIFY_API_SECRET'),

    /**
     * Must EXACTLY match an "Allowed redirection URL" on the app. Shopify
     * compares strings — a trailing slash is a different URL.
     *
     * Defaults to Postman's callback, which you already registered for Etsy.
     * Nothing Postman-specific happens there: the page shows success and the
     * ?code=... we need sits in the address bar.
     */
    redirectUri: str('SHOPIFY_REDIRECT_URI', 'https://oauth.pstmn.io/v1/callback'),

    /**
     * Scopes the connector needs. COMMA separated — Shopify's convention.
     * (Etsy uses spaces, which is an easy mix-up.)
     *
     *   read_products    the catalogue and its SKUs
     *   read_orders      order webhooks, Phase 3
     *   read_inventory   current quantities
     *   write_inventory  the actual sync, Phase 4
     *   read_locations   which location holds the stock
     */
    scopes: 'read_products,read_orders,read_inventory,write_inventory,read_locations',
  },

  etsy: {
    apiKey: optional('ETSY_API_KEY'),
    token: optional('ETSY_TOKEN'),

    /**
     * The app's shared secret, from the same page as the keystring.
     *
     * Optional, and only used for the x-api-key header. Etsy accepts a bare
     * keystring for some apps and demands "keystring:shared_secret" for
     * others; the tell is a 403 reading "Shared secret is required in
     * x-api-key header." Set this and apiKeyHeader() switches form.
     *
     * Note this is NOT part of the PKCE flow — that deliberately has no
     * client secret, which is the whole point of PKCE.
     */
    sharedSecret: optional('ETSY_SHARED_SECRET'),

    /**
     * The long-lived half of the OAuth pair, printed by `npm run etsy:auth`.
     *
     * Access tokens die after an hour; this one lasts far longer and exists
     * solely to mint new ones — no browser, no approval screen. That is what
     * makes an unattended connector possible, so Phase 4 depends on it.
     */
    refreshToken: optional('ETSY_REFRESH_TOKEN'),

    /**
     * Shared secret guarding the Etsy webhook endpoint.
     *
     * Etsy publishes no webhook signing scheme, so this is a secret YOU invent
     * and require in the X-Connector-Secret header — relevant when events
     * reach you through a relay you control, or from the poller.
     *
     * Empty means the endpoint rejects everything. Failing closed is the only
     * sane default for a URL that moves inventory.
     */
    webhookSecret: optional('ETSY_WEBHOOK_SECRET'),
    baseUrl: str('ETSY_BASE_URL', 'https://openapi.etsy.com/v3/application'),

    /**
     * Where Etsy sends the browser back after you approve access.
     *
     * Must EXACTLY match a callback URL registered on your Etsy app — Etsy
     * compares strings, so a trailing slash is a different URL and fails.
     *
     * Defaults to Postman's callback because that one is already registered if
     * you followed postman/README.md. Nothing Postman-specific happens there:
     * the page just displays success, and the ?code=... we need sits in the
     * address bar for you to copy.
     */
    redirectUri: str('ETSY_REDIRECT_URI', 'https://oauth.pstmn.io/v1/callback'),

    /** OAuth endpoints. Note these are NOT on the openapi.etsy.com host that
     *  baseUrl points at — a detail that costs an hour if you miss it. */
    authorizeUrl: 'https://www.etsy.com/oauth/connect',
    tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',

    /**
     * Scopes the connector needs:
     *   listings_r      read listings and their inventory
     *   listings_w      write listings — QUANTITY ONLY, from Phase 5
     *   transactions_r  read orders, for the ORDER_PAID flow
     *   shops_r         read your own shop — required by /users/me and by
     *                   every /shops/{id}/... call, so nothing works without
     *                   it. The build doc's four-scope list omits this.
     *
     * Space separated, which is what the OAuth spec wants.
     */
    scopes: 'listings_r listings_w transactions_r shops_r',
  },

  db: {
    // Resolved to an absolute path so the DB opens the same file whether you
    // run from the project root or from a subdirectory.
    path: resolve(process.cwd(), str('DATABASE_PATH', './data/connector.db')),
  },

  server: {
    host: str('HOST', '127.0.0.1'),
    port: int('PORT', 3000),
  },

  /**
   * The connector's public base URL, e.g. https://connector.example.com
   *
   * Used when registering webhooks so you do not have to retype it. A free
   * cloudflared tunnel issues a NEW url on every restart, which is exactly the
   * kind of thing worth keeping in one place.
   */
  /**
   * SKUs allowed to receive REAL writes, comma separated.
   *
   * The second gate, and the more important one during Phase 4. SYNC_ENABLED
   * is all-or-nothing; this narrows the blast radius to SKUs you have chosen
   * deliberately, so the first real write happens on one low-value listing
   * rather than your whole catalogue.
   *
   * EMPTY MEANS NOTHING IS WRITTEN, even with SYNC_ENABLED=true. An empty
   * allowlist is not "allow everything" — that reading would turn a
   * half-finished configuration into a live sync.
   *
   * Set to "*" to deliberately allow every mapped SKU. That is a decision
   * worth having to type.
   */
  allowlistSkus: optional('ALLOWLIST_SKUS')
    .split(',')
    .map((sku) => sku.trim())
    .filter(Boolean),

  publicUrl: optional('PUBLIC_URL').replace(/\/+$/, ''),

  dashboard: {
    /**
     * Password for the browser stock view at /.
     *
     * The webhook endpoints must be publicly reachable, so this host is on the
     * internet — but your catalogue and stock levels should not be. Empty
     * DISABLES the dashboard rather than opening it: the unconfigured state
     * has to be the safe one, same as the kill switch.
     *
     * Generate one with:  openssl rand -base64 24
     */
    token: optional('DASHBOARD_TOKEN'),
  },

  logLevel: str('LOG_LEVEL', 'info'),
} as const

/**
 * The value for Etsy's x-api-key header.
 *
 * Etsy is inconsistent about this: some apps authenticate with the bare
 * keystring, others require "keystring:shared_secret". Rather than guessing,
 * we use the compound form whenever a shared secret is configured, because an
 * app that accepts the compound form accepts it everywhere — while the bare
 * form fails on apps that want both.
 */
/**
 * May the connector write this SKU to a channel right now?
 *
 * BOTH gates must open. syncEnabled is the master switch; the allowlist is the
 * blast radius. Every channel writer calls this before touching an API, and it
 * is the single place that decision lives — fifteen writers each checking two
 * booleans is fifteen chances to get it subtly wrong.
 */
export function isWriteAllowed(sku: string): { allowed: boolean; reason: string } {
  if (!config.syncEnabled) {
    return { allowed: false, reason: 'SYNC_ENABLED is false (shadow mode)' }
  }
  if (config.allowlistSkus.length === 0) {
    return { allowed: false, reason: 'ALLOWLIST_SKUS is empty — no SKU is permitted' }
  }
  if (config.allowlistSkus.includes('*')) {
    return { allowed: true, reason: 'allowlist is *' }
  }
  if (!config.allowlistSkus.includes(sku)) {
    return { allowed: false, reason: `${sku} is not in ALLOWLIST_SKUS` }
  }
  return { allowed: true, reason: 'allowed' }
}

export function etsyApiKeyHeader(): string {
  return config.etsy.sharedSecret
    ? `${config.etsy.apiKey}:${config.etsy.sharedSecret}`
    : config.etsy.apiKey
}

/**
 * Which credentials are still blank. Used by /health so you can see setup
 * progress in the browser without ever printing a secret.
 */
export function missingCredentials(): string[] {
  const missing: string[] = []
  if (!config.shopify.store || config.shopify.store.startsWith('your-shop')) {
    missing.push('SHOPIFY_STORE')
  }
  if (!config.shopify.token) missing.push('SHOPIFY_TOKEN')
  if (!config.etsy.apiKey) missing.push('ETSY_API_KEY')

  // A refresh token is not a substitute for an access token — it is better.
  // Access tokens last an hour, so a deployed connector should hold a refresh
  // token and mint its own; reporting ETSY_TOKEN as "missing" in that setup
  // would flag the correct configuration as a problem.
  if (!config.etsy.token && !config.etsy.refreshToken) {
    missing.push('ETSY_TOKEN or ETSY_REFRESH_TOKEN')
  }

  return missing
}

/**
 * Call this at the top of any script that talks to a real API. Better a clear
 * crash on line one than a confusing 401 five functions deep.
 */
export function requireCredentials(...names: string[]): void {
  const missing = missingCredentials().filter((name) => names.includes(name))
  if (missing.length > 0) {
    throw new Error(
      `Missing required env vars: ${missing.join(', ')}. ` +
        `Copy .env.example to .env and fill them in.`,
    )
  }
}
