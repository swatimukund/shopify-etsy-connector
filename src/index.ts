/**
 * index.ts — the entrypoint. The only file that *starts* anything.
 *
 * server.ts builds the app; this file decides to run it. Keeping those apart
 * is what lets a future test import buildServer(), fire fake requests at it
 * with app.inject(), and never bind a port or touch a real socket.
 *
 * Boot order matters and is deliberate:
 *   1. Run migrations, so the tables exist before any route can query them.
 *   2. Print a banner, so the mode (shadow vs live) is impossible to miss.
 *   3. Listen.
 *   4. Wire up shutdown handlers, so Ctrl-C closes SQLite cleanly.
 */

import { config, missingCredentials } from './config.js'
import { runMigrations } from './db/migrate.js'
import { closeDb } from './db/index.js'
import { buildServer } from './server.js'
import { startWorker } from './services/queue.js'
import { startEtsyPoller } from './services/etsy-poller.js'
import { startReconciliation } from './services/reconcile.js'

/**
 * Print the startup banner.
 *
 * The single most important line here is the mode. This project's whole safety
 * story is "it writes nothing until you say so", and a safety property you
 * can't see at a glance is one you'll eventually get wrong. So it's printed
 * every boot, in the loudest form a terminal allows.
 */
function printBanner(tables: string[]): void {
  const missing = missingCredentials()

  console.log('')
  console.log('  Shopify ⇄ Etsy connector')
  console.log('  ' + '─'.repeat(58))

  if (config.syncEnabled) {
    // Phase 4 and later. Until then, seeing this means someone edited .env by
    // mistake — which is exactly the mistake worth shouting about.
    console.log('  MODE:      *** LIVE — WRITES ARE ENABLED ***')
  } else {
    console.log('  MODE:      shadow — decisions are logged, nothing is written')
  }

  console.log(`  Database:  ${config.db.path}`)
  console.log(`  Tables:    ${tables.length} (${tables.join(', ')})`)
  console.log(`  Listening: http://${config.server.host}:${config.server.port}`)
  console.log(`  Health:    http://${config.server.host}:${config.server.port}/health`)

  if (missing.length > 0) {
    // Not an error. Phase 0 is expected to run with no credentials at all —
    // you can't fill in a Shopify token before you've created the app. This is
    // a progress checklist, not a failure.
    console.log('')
    console.log(`  Not yet configured: ${missing.join(', ')}`)
    console.log('  (fine for Phase 0 — the server runs without them)')
  }

  console.log('')
}

async function main(): Promise<void> {
  // Migrate BEFORE the server can accept a request. schema.sql is entirely
  // "IF NOT EXISTS", so this is a no-op on every boot after the first — cheap
  // enough to always run, and it means a fresh clone works with one command.
  const tables = runMigrations()

  const app = buildServer()

  // Fastify's listen() rejects on a bad host or a port already in use. Catch
  // it here so the failure is one readable line rather than a stack trace.
  try {
    await app.listen({ host: config.server.host, port: config.server.port })
  } catch (err) {
    app.log.error(err)
    closeDb()
    process.exit(1)
  }

  printBanner(tables)

  // The single queue worker. Concurrency of exactly one is the race-condition
  // fix, so this is started once here and nowhere else.
  const worker = startWorker((message) => app.log.warn(message))

  // Flow A. Etsy publishes no webhooks, so its sales are only noticed by
  // asking. Skipped entirely without credentials, so a half-configured
  // connector does not log a failure every minute.
  const etsyConfigured = Boolean(config.etsy.apiKey && (config.etsy.token || config.etsy.refreshToken))
  const poller = etsyConfigured ? startEtsyPoller((message) => app.log.info(message)) : null
  if (!etsyConfigured) {
    console.log('  Etsy poller: NOT started (no Etsy credentials) — Etsy sales will go unnoticed.')
  }

  // Flow C. The safety net that catches everything the other two miss.
  const sweeper = startReconciliation((message) => app.log.info(message))

  // ---------------------------------------------------------------------------
  // Graceful shutdown.
  //
  // Ctrl-C sends SIGINT; a host like Fly.io (Phase 7) sends SIGTERM before it
  // stops the machine. Both should mean the same thing: stop accepting new
  // requests, finish what's in flight, then close SQLite so the write-ahead log
  // is checkpointed back into the .db file and no stale -wal sidecar is left.
  //
  // The `closing` guard matters because an impatient double Ctrl-C would
  // otherwise start a second shutdown while the first is still running.
  // ---------------------------------------------------------------------------
  let closing = false

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return
    closing = true

    console.log(`\n  ${signal} received — shutting down.`)
    try {
      // Stop claiming new jobs before closing the database underneath the
      // worker. Anything still pending survives in SQLite for the next boot.
      worker.stop()
      poller?.stop()
      sweeper.stop()
      await app.close()
      closeDb()
      console.log('  Server closed, database checkpointed. Bye.\n')
      process.exit(0)
    } catch (err) {
      console.error('  Error during shutdown:', err)
      process.exit(1)
    }
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  // A promise rejection nobody caught is a bug, not a warning. Newer Node
  // already exits on these, but logging first turns a silent death into a
  // diagnosable one — which matters a lot once this runs unattended.
  process.on('unhandledRejection', (reason) => {
    app.log.error({ reason }, 'unhandled promise rejection')
  })
}

main().catch((err) => {
  console.error('Fatal error during startup:', err)
  closeDb()
  process.exit(1)
})
