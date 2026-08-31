/**
 * routes/dashboard.ts — a small browser view of both catalogues.
 *
 * Two buttons: fetch Shopify, fetch Etsy. Each shows SKUs and quantities, and
 * marks which SKUs are mapped in sku_map so you can see coverage at a glance.
 *
 * WHY IT IS PASSWORD PROTECTED
 *
 * The webhook endpoints must be publicly reachable — Shopify's servers have to
 * POST to them — so this host is exposed to the internet. Your catalogue,
 * SKUs and stock levels are not something to publish alongside them.
 *
 * Basic auth is enough here: it is carried over HTTPS (NPM terminates TLS),
 * browsers implement it natively, and fetch() from the page inherits the
 * credentials automatically. It protects a read-only view, not a write path.
 *
 * With no DASHBOARD_TOKEN configured the dashboard is DISABLED rather than
 * open. Same principle as the kill switch: the unconfigured state must be the
 * safe one.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.js'
import { fetchShopifyCatalogue } from '../channels/shopify.js'
import { fetchEtsyCatalogue } from '../channels/etsy.js'
import { getDb } from '../db/index.js'
import { queueStats } from '../services/queue.js'
import { getLastSweep, getLastSweepAt } from '../services/reconcile.js'
import { getLastPollAt } from '../services/etsy-poller.js'
import { shopifyGraphql } from '../channels/shopify.js'
import { safeEqual } from '../lib/hmac.js'

/** Returns true when the request may proceed; otherwise replies and returns false. */
function authorise(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!config.dashboard.token) {
    reply.code(503).type('text/plain').send(
      'Dashboard disabled.\n\n' +
        'Set DASHBOARD_TOKEN in .env (or as a deploy secret) to enable it.\n' +
        'Leaving it unset keeps your catalogue off a public URL.\n',
    )
    return false
  }

  const header = request.headers.authorization

  if (!header || !header.startsWith('Basic ')) {
    reply
      .header('WWW-Authenticate', 'Basic realm="connector", charset="UTF-8"')
      .code(401)
      .type('text/plain')
      .send('Authentication required.')
    return false
  }

  // "user:password" — the username is ignored, only the password must match,
  // so you can type anything as the user.
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const password = decoded.slice(decoded.indexOf(':') + 1)

  if (!safeEqual(password, config.dashboard.token)) {
    request.log.warn('dashboard: bad password')
    reply
      .header('WWW-Authenticate', 'Basic realm="connector", charset="UTF-8"')
      .code(401)
      .type('text/plain')
      .send('Wrong password.')
    return false
  }

  return true
}

/** SKUs that are mapped, so the UI can show which rows the connector can act on. */
function mappedSkus(): Set<string> {
  const rows = getDb().prepare(`SELECT sku FROM sku_map WHERE active = 1`).all() as Array<{
    sku: string
  }>
  return new Set(rows.map((row) => row.sku))
}

/** The local master, for comparison against what each channel reports. */
function masterStock(): Map<string, number> {
  const rows = getDb().prepare(`SELECT sku, quantity FROM stock`).all() as Array<{
    sku: string
    quantity: number
  }>
  return new Map(rows.map((row) => [row.sku, row.quantity]))
}

/**
 * Is the orders/create webhook actually registered, and pointing where we think?
 *
 * The most common silent failure in this whole system is a webhook that was
 * never registered, or was registered against an old URL — the connector looks
 * perfectly healthy and simply never hears about a sale.
 *
 * Cached for ten minutes: it needs a Shopify call, and the answer changes only
 * when someone changes it.
 */
let webhookCache: { at: number; value: unknown } | null = null

async function webhookStatus(): Promise<unknown> {
  const TEN_MINUTES = 10 * 60 * 1000
  if (webhookCache && Date.now() - webhookCache.at < TEN_MINUTES) return webhookCache.value

  let value: unknown
  try {
    const body = await shopifyGraphql<{
      webhookSubscriptions: {
        edges: Array<{
          node: { id: string; topic: string; endpoint: { callbackUrl?: string } }
        }>
      }
    }>(`{ webhookSubscriptions(first: 25) { edges { node { id topic
          endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } } } }`)

    const subs = (body.data?.webhookSubscriptions.edges ?? []).map((e) => e.node)
    const orders = subs.find((s) => s.topic === 'ORDERS_CREATE')
    value = {
      registered: Boolean(orders),
      topic: orders?.topic ?? null,
      callbackUrl: orders?.endpoint?.callbackUrl ?? null,
      total: subs.length,
      checkedAt: new Date().toISOString(),
      error: null,
    }
  } catch (err) {
    // A failed check must not break the dashboard; report it as unknown.
    value = {
      registered: null,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: new Date().toISOString(),
    }
  }

  webhookCache = { at: Date.now(), value }
  return value
}

export function registerDashboardRoutes(app: FastifyInstance): void {
  app.get('/', async (request, reply) => {
    if (!authorise(request, reply)) return
    return reply.type('text/html; charset=utf-8').send(PAGE)
  })


  /**
   * GET /status — the operator's page.
   *
   * /health answers "is it running". This answers "is it RIGHT": what it
   * decided recently, what is stuck, and where the channels disagree.
   *
   * Behind the same password as the dashboard, since it exposes SKUs and
   * quantities.
   */
  app.get('/status', async (request, reply) => {
    if (!authorise(request, reply)) return

    const db = getDb()

    const recent = db
      .prepare(
        `SELECT created_at, sku, channel, intended_quantity, result, detail
           FROM sync_log ORDER BY id DESC LIMIT 25`,
      )
      .all()

    const unresolved = db
      .prepare(
        `SELECT id, sku, channel, target_quantity, last_error, created_at
           FROM dead_letter WHERE resolved_at IS NULL ORDER BY id DESC`,
      )
      .all()

    // A row with received_at but no processed_at means the connector died
    // mid-event — worth surfacing, because nothing else will tell you.
    const unfinished = db
      .prepare(`SELECT event_id, channel, received_at FROM events WHERE processed_at IS NULL`)
      .all()

    const byResult = db
      .prepare(`SELECT result, COUNT(*) AS n FROM sync_log GROUP BY result`)
      .all() as Array<{ result: string; n: number }>

    const sweep = getLastSweep()

    return {
      mode: config.syncEnabled ? 'LIVE — writes enabled' : 'shadow — no writes',
      allowlist: config.allowlistSkus.length > 0 ? config.allowlistSkus : '(empty — nothing may be written)',
      queue: queueStats(),
      syncLogTotals: Object.fromEntries(byResult.map((row) => [row.result, row.n])),
      reconciliation: sweep
        ? {
            ranAt: sweep.ranAt,
            checked: sweep.checked,
            mismatches: sweep.drift.length,
            drift: sweep.drift,
            errors: sweep.errors,
          }
        : 'no sweep has run yet',
      // The things that need a human.
      deadLetter: unresolved,
      unfinishedEvents: unfinished,
      recentDecisions: recent,
    }
  })


  /**
   * GET /api/overview — everything the dashboard needs, from the DATABASE only.
   *
   * Deliberately fast: no channel APIs, so it can be polled every 20 seconds
   * without touching a rate limit. The two catalogue endpoints below are the
   * slow ones and stay behind explicit buttons.
   *
   * The one exception is the webhook registration check, which needs Shopify —
   * so it is cached for ten minutes and never blocks the rest of the response.
   */
  app.get('/api/overview', async (request, reply) => {
    if (!authorise(request, reply)) return

    const db = getDb()
    const one = <T>(sql: string, ...args: unknown[]): T =>
      db.prepare(sql).get(...args) as T

    // Real orders and test ones are counted apart. Both a synthetic webhook
    // from webhook:test and a Shopify test-mode order carry test:true, and
    // showing them together makes "last order 13d ago" read as a real sale
    // that never happened.
    const shopifyEvents = one<{ n: number; last: string | null }>(
      `SELECT COUNT(*) AS n, MAX(received_at) AS last
         FROM events
        WHERE channel = 'shopify'
          AND COALESCE(json_extract(payload, '$.test'), 0) NOT IN (1, 'true')`,
    )
    const shopifyTests = one<{ n: number; last: string | null }>(
      `SELECT COUNT(*) AS n, MAX(received_at) AS last
         FROM events
        WHERE channel = 'shopify'
          AND COALESCE(json_extract(payload, '$.test'), 0) IN (1, 'true')`,
    )
    const etsyEvents = one<{ n: number; last: string | null }>(
      `SELECT COUNT(*) AS n, MAX(received_at) AS last FROM events WHERE channel = 'etsy'`,
    )

    const sweep = getLastSweep()

    return {
      // The page computes "how long ago" against this rather than the viewer's
      // clock, which may differ from the server's.
      serverTime: new Date().toISOString(),

      // Lets the page distinguish "has not run yet" from "has stopped". Both
      // look like a null timestamp; only uptime separates them, and without it
      // every deploy shows two red tiles for fifteen minutes.
      uptimeSeconds: Math.round(process.uptime()),

      mode: {
        syncEnabled: config.syncEnabled,
        label: config.syncEnabled ? 'LIVE — writes enabled' : 'shadow — no writes',
        allowlist: config.allowlistSkus,
      },

      workers: {
        lastEtsyPollAt: getLastPollAt(),
        lastReconcileAt: getLastSweepAt(),
      },

      webhook: await webhookStatus(),

      events: {
        shopifyCount: shopifyEvents.n,
        shopifyLast: shopifyEvents.last,
        shopifyTestCount: shopifyTests.n,
        shopifyTestLast: shopifyTests.last,
        etsyCount: etsyEvents.n,
        etsyLast: etsyEvents.last,
        unfinished: one<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events WHERE processed_at IS NULL`,
        ).n,
      },

      queue: queueStats(),

      sweep: sweep
        ? { ranAt: sweep.ranAt, checked: sweep.checked, drift: sweep.drift, errors: sweep.errors }
        : null,

      coverage: {
        mapped: one<{ n: number }>(`SELECT COUNT(*) AS n FROM sku_map WHERE active = 1`).n,
        retired: one<{ n: number }>(`SELECT COUNT(*) AS n FROM sku_map WHERE active = 0`).n,
        seeded: one<{ n: number }>(`SELECT COUNT(*) AS n FROM stock`).n,
      },

      deadLetter: db
        .prepare(
          `SELECT id, sku, channel, target_quantity, last_error, created_at
             FROM dead_letter WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 10`,
        )
        .all(),

      recent: db
        .prepare(
          `SELECT created_at, sku, channel, intended_quantity, result, detail
             FROM sync_log ORDER BY id DESC LIMIT 15`,
        )
        .all(),
    }
  })

  app.get('/api/catalogue/shopify', async (request, reply) => {
    if (!authorise(request, reply)) return

    const mapped = mappedSkus()
    const master = masterStock()

    try {
      const { variants, pages } = await fetchShopifyCatalogue()
      return {
        channel: 'shopify',
        pages,
        total: variants.length,
        items: variants
          .map((v) => ({
            sku: v.sku,
            title: v.productTitle,
            quantity: v.quantity,
            mapped: v.sku ? mapped.has(v.sku) : false,
            master: v.sku ? (master.get(v.sku) ?? null) : null,
          }))
          .sort((a, b) => (a.sku || '~').localeCompare(b.sku || '~')),
      }
    } catch (err) {
      // Surface the real message — these are almost always a missing scope or
      // an expired credential, and hiding that helps nobody.
      reply.code(502)
      return { channel: 'shopify', error: err instanceof Error ? err.message : String(err) }
    }
  })

  app.get('/api/catalogue/etsy', async (request, reply) => {
    if (!authorise(request, reply)) return

    const mapped = mappedSkus()
    const master = masterStock()

    try {
      const { variants, listingCount, failed } = await fetchEtsyCatalogue()
      return {
        channel: 'etsy',
        listings: listingCount,
        total: variants.length,
        failed: failed.length,
        items: variants
          .map((v) => ({
            sku: v.sku,
            title: v.title,
            quantity: v.quantity,
            listingId: v.listingId,
            mapped: v.sku ? mapped.has(v.sku) : false,
            master: v.sku ? (master.get(v.sku) ?? null) : null,
          }))
          .sort((a, b) => (a.sku || '~').localeCompare(b.sku || '~')),
      }
    } catch (err) {
      reply.code(502)
      return { channel: 'etsy', error: err instanceof Error ? err.message : String(err) }
    }
  })
}

/**
 * The page. Deliberately a single self-contained string: no build step, no
 * bundler, no static file serving to configure. It is one screen with two
 * buttons — anything more elaborate would cost more than it is worth.
 */
/**
 * The page.
 *
 * A single self-contained string — no build step, no bundler, no static file
 * serving to configure.
 *
 * DESIGN INTENT
 *
 * This is an operations dashboard, not a report. It answers one question on
 * sight: is the connector actually doing its job right now? Four background
 * loops run invisibly — the webhook receiver, the Etsy poller, the
 * reconciliation sweep, the queue worker — and each is silent when healthy,
 * so "no news" cannot be distinguished from "dead" without timestamps.
 *
 * Status is never carried by colour alone: every state ships an icon AND a
 * word, so it survives colourblindness, greyscale printing and forced-colours
 * mode. The status hues are the reserved good/warning/critical steps and are
 * never reused for anything decorative.
 *
 * The overview auto-refreshes because staleness is the thing being measured.
 * The two catalogue buttons stay manual: each hits a live API, and the Etsy
 * one takes a minute.
 */
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connector</title>
<style>
  :root {
    --bg:#fbfaf8; --card:#fff; --fg:#1a1a19; --muted:#6b6862; --line:#e6e2db;
    --good:#0ca30c; --warn:#fab219; --crit:#d03b3b; --info:#6b6862;
    --accent:#7a5c3e;
  }
  :root:not([data-theme="light"]) { }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg:#17150f; --card:#201d16; --fg:#ece7de; --muted:#9c948a; --line:#322c22;
      --info:#9c948a; --accent:#c9a227;
    }
  }
  :root[data-theme="dark"] {
    --bg:#17150f; --card:#201d16; --fg:#ece7de; --muted:#9c948a; --line:#322c22;
    --info:#9c948a; --accent:#c9a227;
  }
  *{box-sizing:border-box}
  body{margin:0;padding:1.75rem 1.25rem;background:var(--bg);color:var(--fg);
    font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  .wrap{max-width:1080px;margin:0 auto}
  header{display:flex;align-items:baseline;gap:.75rem;flex-wrap:wrap;margin-bottom:.35rem}
  h1{font-size:1.35rem;margin:0;font-weight:600}
  .mode{font-size:.8rem;padding:.2rem .6rem;border-radius:999px;border:1px solid var(--line)}
  .sub{color:var(--muted);font-size:.85rem;margin:0 0 1.25rem}
  h2{font-size:.78rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);
    margin:1.75rem 0 .6rem;font-weight:600}
  .tiles{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(215px,1fr))}
  .tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:.85rem 1rem}
  .tile .name{font-size:.78rem;color:var(--muted);margin-bottom:.35rem}
  .tile .val{font-size:1.5rem;font-weight:600;line-height:1.15}
  .tile .note{font-size:.78rem;color:var(--muted);margin-top:.25rem}
  /* status = icon + word + colour, never colour alone */
  .st{display:inline-flex;align-items:center;gap:.35rem;font-size:.82rem;font-weight:600}
  .st .ic{font-size:.9rem;line-height:1}
  .good{color:var(--good)} .warn{color:var(--warn)} .crit{color:var(--crit)} .info{color:var(--info)}
  .scroll{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:var(--card)}
  table{border-collapse:collapse;width:100%;font-size:.85rem}
  th,td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid var(--line);white-space:nowrap}
  th{font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
  tr:last-child td{border-bottom:none}
  td.wrap-cell{white-space:normal;color:var(--muted);max-width:460px}
  .pill{font-size:.72rem;padding:.1rem .45rem;border-radius:4px;border:1px solid var(--line);color:var(--muted)}
  button{font:inherit;font-weight:500;padding:.6rem 1.15rem;border-radius:8px;
    border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
  button:hover:not(:disabled){border-color:var(--accent)}
  button:disabled{opacity:.55;cursor:progress}
  .row{display:flex;gap:.6rem;flex-wrap:wrap;align-items:center}
  .empty{padding:.9rem 1rem;color:var(--muted);font-size:.85rem}
  .err{border:1px solid var(--crit);border-radius:10px;padding:.9rem;white-space:pre-wrap;
    font-family:ui-monospace,monospace;font-size:.8rem}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Connector</h1>
    <span class="mode" id="mode">…</span>
  </header>
  <p class="sub" id="sub">Loading…</p>

  <h2>Is it working?</h2>
  <div class="tiles" id="health"></div>

  <div id="alerts"></div>

  <h2>Coverage</h2>
  <div class="tiles" id="coverage"></div>

  <h2>Recent decisions</h2>
  <div class="scroll" id="recent"><div class="empty">Loading…</div></div>

  <h2>Live catalogue</h2>
  <div class="row">
    <button id="bShopify">Shopify stock</button>
    <button id="bEtsy">Etsy stock</button>
    <span class="sub" id="catStatus" style="margin:0"></span>
  </div>
  <div id="catalogue"></div>
</div>

<script>
const $ = (id) => document.getElementById(id)
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))

/** Seconds between two ISO timestamps, or null if either is missing. */
function agoSeconds(iso, now) {
  if (!iso) return null
  const t = Date.parse(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.round((Date.parse(now) - t) / 1000))
}

function human(sec) {
  if (sec === null) return 'never'
  if (sec < 60) return sec + 's ago'
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago'
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago'
  return Math.floor(sec / 86400) + 'd ago'
}

/** Icon + word + colour. Colour never carries the meaning by itself. */
function status(kind, word) {
  const icon = { good: '●', warn: '▲', crit: '✕', info: '○' }[kind]
  return '<span class="st ' + kind + '"><span class="ic">' + icon + '</span>' + word + '</span>'
}

function loopWord(kind) {
  return { good: 'running', warn: 'late', crit: 'stopped', info: 'starting' }[kind]
}

function tile(name, value, note) {
  return '<div class="tile"><div class="name">' + name + '</div>' +
         '<div class="val">' + value + '</div>' +
         '<div class="note">' + (note || '') + '</div></div>'
}

/** Freshness thresholds per loop, in seconds. */
function freshness(sec, goodUnder, warnUnder, uptime, firstRunAfter) {
  // Never run, but the connector has not been up long enough for it to have
  // run yet — that is starting up, not broken.
  if (sec === null) return uptime < firstRunAfter + 60 ? 'info' : 'crit'
  if (sec <= goodUnder) return 'good'
  if (sec <= warnUnder) return 'warn'
  return 'crit'
}

async function loadOverview() {
  let d
  try {
    const r = await fetch('/api/overview')
    d = await r.json()
  } catch (e) {
    $('sub').innerHTML = '<span class="st crit"><span class="ic">✕</span>cannot reach the connector</span>'
    return
  }

  const now = d.serverTime

  // ---- mode -------------------------------------------------------------
  $('mode').textContent = d.mode.label
  $('mode').className = 'mode ' + (d.mode.syncEnabled ? 'crit' : 'info')
  $('sub').textContent = 'Server time ' + now.slice(11, 19) + ' UTC · refreshes every 20s'

  // ---- the four loops ---------------------------------------------------
  const pollSec = agoSeconds(d.workers.lastEtsyPollAt, now)
  const reconSec = agoSeconds(d.workers.lastReconcileAt, now)
  const shopSec = agoSeconds(d.events.shopifyLast, now)

  // Etsy polls every 60s; two missed cycles is a warning.
  const pollKind = freshness(pollSec, 150, 600, d.uptimeSeconds, 60)
  // The sweep runs every 15 min; allow one missed cycle before alarming.
  const reconKind = freshness(reconSec, 1200, 2400, d.uptimeSeconds, 900)

  const wh = d.webhook || {}
  const whKind = wh.registered === true ? 'good' : wh.registered === false ? 'crit' : 'warn'
  const whWord = wh.registered === true ? 'registered' : wh.registered === false ? 'NOT registered' : 'unknown'

  const q = d.queue || {}
  const stuck = (q.failed || 0) + (q.dead_letter || 0) + (d.deadLetter || []).length
  const queueKind = stuck > 0 ? 'crit' : (q.pending || 0) > 0 ? 'warn' : 'good'
  const queueWord = stuck > 0 ? 'attention' : (q.pending || 0) > 0 ? 'working' : 'idle'

  $('health').innerHTML =
    tile('Shopify webhook', status(whKind, whWord),
         wh.callbackUrl ? esc(String(wh.callbackUrl).split('://').pop()) : (wh.error ? 'check failed' : '')) +
    tile('Last real Shopify order',
         d.events.shopifyCount ? human(shopSec) : status('info', 'none yet'),
         d.events.shopifyCount + ' real · ' + d.events.shopifyTestCount + ' test' +
           (d.events.shopifyTestCount ? ' (last ' + human(agoSeconds(d.events.shopifyTestLast, now)) + ')' : '')) +
    tile('Etsy poller', status(pollKind, loopWord(pollKind)),
         'last pass ' + human(pollSec) + ' · every 60s') +
    tile('Reconciliation', status(reconKind, loopWord(reconKind)),
         'last sweep ' + human(reconSec) + ' · every 15m') +
    tile('Queue worker', status(queueKind, queueWord),
         (q.pending || 0) + ' pending · ' + (q.done || 0) + ' done · ' + (q.failed || 0) + ' failed') +
    tile('Drift', d.sweep ? (d.sweep.drift.length === 0 ? status('good', 'none') : status('crit', d.sweep.drift.length + ' mismatch' + (d.sweep.drift.length > 1 ? 'es' : ''))) : status('info', 'no sweep yet'),
         d.sweep ? d.sweep.checked + ' SKU(s) compared' : 'first sweep is 15m after boot')

  // ---- things that need a human ----------------------------------------
  let alerts = ''
  if (d.sweep && d.sweep.drift.length) {
    alerts += '<h2>Drift — channels disagree with the master</h2><div class="scroll"><table><thead><tr>' +
      '<th>SKU</th><th>Channel</th><th>Master</th><th>Channel says</th></tr></thead><tbody>' +
      d.sweep.drift.map(x => '<tr><td>' + esc(x.sku) + '</td><td>' + esc(x.channel) +
        '</td><td>' + esc(x.master) + '</td><td class="crit">' + esc(x.channelQuantity) + '</td></tr>').join('') +
      '</tbody></table></div>'
  }
  if ((d.deadLetter || []).length) {
    alerts += '<h2>Dead letters — writes that gave up</h2><div class="scroll"><table><thead><tr>' +
      '<th>SKU</th><th>Channel</th><th>Target</th><th>Error</th><th>When</th></tr></thead><tbody>' +
      d.deadLetter.map(x => '<tr><td>' + esc(x.sku) + '</td><td>' + esc(x.channel) + '</td><td>' +
        esc(x.target_quantity) + '</td><td class="wrap-cell">' + esc(x.last_error) + '</td><td>' +
        esc(x.created_at) + '</td></tr>').join('') + '</tbody></table></div>'
  }
  if (d.events.unfinished) {
    alerts += '<h2>Unfinished events</h2><div class="scroll"><div class="empty">' +
      d.events.unfinished + ' event(s) arrived but never finished processing — the connector may have died mid-event.</div></div>'
  }
  $('alerts').innerHTML = alerts

  // ---- coverage ---------------------------------------------------------
  $('coverage').innerHTML =
    tile('Mapped SKUs', d.coverage.mapped, d.coverage.retired + ' retired') +
    tile('Master seeded', d.coverage.seeded, 'stock rows') +
    tile('Etsy orders seen', d.events.etsyCount, 'last ' + human(agoSeconds(d.events.etsyLast, now))) +
    tile('Writes allowed', d.mode.syncEnabled ? (d.mode.allowlist.length ? esc(d.mode.allowlist.join(', ')) : status('good','none — allowlist empty')) : status('good', 'none — shadow'),
         d.mode.syncEnabled ? 'ALLOWLIST_SKUS' : 'SYNC_ENABLED is false')

  // ---- recent decisions -------------------------------------------------
  const kindOf = { ok: 'good', shadow: 'info', skipped: 'info', error: 'crit' }
  $('recent').innerHTML = (d.recent || []).length
    ? '<table><thead><tr><th>When</th><th>Result</th><th>SKU</th><th>Channel</th><th>Qty</th><th>Detail</th></tr></thead><tbody>' +
      d.recent.map(r => '<tr><td>' + esc(r.created_at) + '</td><td>' +
        status(kindOf[r.result] || 'info', r.result) + '</td><td>' + esc(r.sku) + '</td><td>' +
        esc(r.channel) + '</td><td>' + esc(r.intended_quantity) + '</td><td class="wrap-cell">' +
        esc(r.detail) + '</td></tr>').join('') + '</tbody></table>'
    : '<div class="empty">Nothing yet. Rows appear here when a sale arrives or the sweep finds drift.</div>'
}

// ---- live catalogue (manual: each hits a real API) ----------------------
const buttons = [$('bShopify'), $('bEtsy')]
async function loadCatalogue(channel) {
  buttons.forEach(b => b.disabled = true)
  $('catalogue').innerHTML = ''
  $('catStatus').textContent = channel === 'etsy'
    ? 'Fetching Etsy — one call per listing, can take a minute…'
    : 'Fetching Shopify…'
  const started = Date.now()
  try {
    const res = await fetch('/api/catalogue/' + channel)
    const data = await res.json()
    const secs = ((Date.now() - started) / 1000).toFixed(1)
    if (data.error) {
      $('catStatus').textContent = 'Failed after ' + secs + 's'
      $('catalogue').innerHTML = '<div class="err">' + esc(data.error) + '</div>'
      return
    }
    const drift = data.items.filter(i => i.master !== null && i.master !== i.quantity)
    $('catStatus').textContent = data.total + ' variants in ' + secs + 's · ' + drift.length + ' differ from master'
    $('catalogue').innerHTML = '<div class="scroll" style="margin-top:.75rem"><table><thead><tr>' +
      '<th>SKU</th><th>Qty</th><th>Master</th><th>Mapped</th><th>Title</th></tr></thead><tbody>' +
      data.items.map(i => '<tr><td>' + (i.sku ? esc(i.sku) : '<span class="crit">no SKU</span>') +
        '</td><td>' + esc(i.quantity ?? '–') + '</td><td' +
        (i.master !== null && i.master !== i.quantity ? ' class="crit"' : '') + '>' +
        (i.master === null ? '–' : esc(i.master)) + '</td><td>' +
        (i.mapped ? '<span class="pill">yes</span>' : '') + '</td><td class="wrap-cell">' +
        esc(i.title) + '</td></tr>').join('') + '</tbody></table></div>'
  } catch (e) {
    $('catStatus').textContent = 'Request failed'
    $('catalogue').innerHTML = '<div class="err">' + esc(e.message) + '</div>'
  } finally {
    buttons.forEach(b => b.disabled = false)
  }
}
$('bShopify').onclick = () => loadCatalogue('shopify')
$('bEtsy').onclick = () => loadCatalogue('etsy')

loadOverview()
setInterval(loadOverview, 20000)
</script>
</body>
</html>`
