/**
 * server.ts — builds the Fastify app and registers routes.
 *
 * Deliberately split from index.ts: this file only *constructs* the server,
 * it never starts listening. That separation means a test (or a later script)
 * can build an app and fire fake requests at it via `app.inject()` without
 * binding a real port.
 *
 * Right now there is exactly one route. Phase 3 adds the two webhook
 * receivers, Phase 6 adds /status.
 */

import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { config, missingCredentials } from './config.js'
import { getDb, pingDb } from './db/index.js'
import { getLastSweepAt } from './services/reconcile.js'
import { getLastPollAt } from './services/etsy-poller.js'
import { registerWebhookRoutes } from './routes/webhooks.js'
import { registerDashboardRoutes } from './routes/dashboard.js'
import { queueStats } from './services/queue.js'

export function buildServer(): FastifyInstance {
  const app = Fastify({
    // Fastify logs via pino (fast, structured JSON). pino-pretty reformats
    // that JSON into readable colour for a human terminal — worth it locally,
    // pointless once a host is collecting JSON logs, hence the conditional.
    logger:
      process.env['NODE_ENV'] === 'production'
        ? { level: config.logLevel }
        : {
            level: config.logLevel,
            transport: {
              target: 'pino-pretty',
              options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
            },
          },

    // Webhook signature verification (Phase 3) must hash the EXACT bytes the
    // channel sent. Once Fastify parses JSON and you re-serialise it, key
    // order and whitespace can shift and the HMAC no longer matches. So we
    // keep the untouched raw body on the request now, rather than discovering
    // the problem later.
    //
    // 1 MB cap: a large Shopify order payload is a few tens of KB, so this is
    // generous while still refusing anything absurd.
    bodyLimit: 1_048_576,

    // Fastify logs every request twice — "incoming request" and "request
    // completed". The Docker healthcheck hits /health every 30 seconds, which
    // is 5,760 lines a day burying anything that matters. Turn the automatic
    // logging off and log deliberately in the hook below instead.
    disableRequestLogging: true,
  })

  // Log real traffic, skip the healthcheck. Webhooks and dashboard hits still
  // appear; the every-30-seconds liveness probe does not.
  app.addHook('onResponse', (request, reply, done) => {
    if (request.url !== '/health') {
      request.log.info(
        { method: request.method, url: request.url, status: reply.statusCode },
        'request',
      )
    }
    done()
  })

  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      // Stash the raw bytes...
      ;(req as { rawBody?: Buffer }).rawBody = body as Buffer
      // ...then hand back the parsed object as normal.
      try {
        const text = (body as Buffer).toString('utf8')
        done(null, text.length === 0 ? {} : JSON.parse(text))
      } catch (err) {
        done(err as Error, undefined)
      }
    },
  )

  /**
   * GET /health — "is this thing on, and how far is setup?"
   *
   * Answers four questions at a glance:
   *   1. Is the process up?
   *   2. Can it read the database?
   *   3. Is the kill switch off (shadow mode) or on (live writes)?
   *   4. Which credentials are still blank?
   *
   * It reports the NAMES of missing credentials, never any value. A health
   * endpoint that leaked a token would be a nasty own goal.
   */
  app.get('/health', async (_req, reply) => {
    const dbOk = pingDb()
    const missing = missingCredentials()

    let counts: Record<string, number> = {}
    if (dbOk) {
      const db = getDb()
      const countOf = (table: string) =>
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      counts = {
        sku_map: countOf('sku_map'),
        stock: countOf('stock'),
        events: countOf('events'),
        sync_log: countOf('sync_log'),
        jobs: countOf('jobs'),
        dead_letter: countOf('dead_letter'),
      }
    }

    const healthy = dbOk
    reply.code(healthy ? 200 : 503)

    return {
      status: healthy ? 'ok' : 'degraded',
      // The headline. Until Phase 4 this must always read "shadow".
      mode: config.syncEnabled ? 'LIVE — writes enabled' : 'shadow — no writes',
      syncEnabled: config.syncEnabled,
      database: {
        ok: dbOk,
        path: config.db.path,
        rows: counts,
      },
      // Queue health is the first place to look when something feels stuck:
      // a growing 'pending' means the worker is behind, and any unresolved
      // dead_letter row means a channel is out of sync right now.
      queue: dbOk ? queueStats() : {},
      credentials: {
        configured: missing.length === 0,
        missing,
      },
      // WORKER LIVENESS.
      //
      // Both background loops are silent when there is nothing to report — no
      // sales, no drift — so "no log lines" cannot distinguish healthy from
      // dead. These timestamps can: if lastReconcileAt is hours old, the sweep
      // has stopped, whatever the logs say.
      //
      // null simply means it has not completed a cycle yet since boot.
      workers: {
        lastEtsyPollAt: getLastPollAt(),
        lastReconcileAt: getLastSweepAt(),
      },
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    }
  })

  registerWebhookRoutes(app)
  registerDashboardRoutes(app)

  return app
}
