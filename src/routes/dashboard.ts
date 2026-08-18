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
import { getLastSweep } from '../services/reconcile.js'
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
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connector — stock</title>
<style>
  :root {
    --bg: #fbfaf8; --fg: #1a1a1a; --muted: #6b6b6b; --line: #e2ded8;
    --card: #ffffff; --accent: #7a5c3e; --warn: #a8442a;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #17150f; --fg: #ece7de; --muted: #9c948a; --line: #322c22;
      --card: #201d16; --accent: #c9a227; --warn: #e0785a;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 2rem 1.25rem; background: var(--bg); color: var(--fg);
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .wrap { max-width: 1000px; margin: 0 auto; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; font-weight: 600; }
  .sub { color: var(--muted); margin: 0 0 1.5rem; font-size: .9rem; }
  .buttons { display: flex; gap: .75rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
  button {
    font: inherit; font-weight: 500; padding: .7rem 1.4rem; border-radius: 8px;
    border: 1px solid var(--line); background: var(--card); color: var(--fg);
    cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:disabled { opacity: .55; cursor: progress; }
  .status { color: var(--muted); font-size: .9rem; margin-bottom: 1rem; min-height: 1.4em; }
  .summary { display: flex; gap: 1.5rem; flex-wrap: wrap; margin-bottom: 1rem; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: .6rem 1rem; }
  .stat b { display: block; font-size: 1.3rem; }
  .stat span { color: var(--muted); font-size: .8rem; }
  .scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
  table { border-collapse: collapse; width: 100%; font-size: .88rem; }
  th, td { text-align: left; padding: .55rem .8rem; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { font-weight: 600; color: var(--muted); font-size: .78rem; text-transform: uppercase; letter-spacing: .04em; }
  tr:last-child td { border-bottom: none; }
  td.title { white-space: normal; max-width: 380px; color: var(--muted); }
  .tag { font-size: .72rem; padding: .12rem .45rem; border-radius: 4px; border: 1px solid var(--line); }
  .nosku { color: var(--warn); }
  .drift { color: var(--warn); font-weight: 600; }
  .err { border: 1px solid var(--warn); border-radius: 8px; padding: 1rem; white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: .82rem; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Stock</h1>
  <p class="sub">Live from each channel. Read-only — this page never writes anywhere.</p>

  <div class="buttons">
    <button id="shopify">Shopify stock</button>
    <button id="etsy">Etsy stock</button>
  </div>

  <div class="status" id="status"></div>
  <div id="out"></div>
</div>

<script>
const statusEl = document.getElementById('status')
const out = document.getElementById('out')
const buttons = [document.getElementById('shopify'), document.getElementById('etsy')]

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))
}

async function load(channel) {
  buttons.forEach(b => b.disabled = true)
  out.innerHTML = ''
  // Etsy needs one call per listing, so it is genuinely slow — say so rather
  // than letting it look hung.
  statusEl.textContent = channel === 'etsy'
    ? 'Fetching Etsy… one call per listing, this can take a minute.'
    : 'Fetching Shopify…'

  const started = Date.now()
  try {
    const response = await fetch('/api/catalogue/' + channel)
    const data = await response.json()
    const seconds = ((Date.now() - started) / 1000).toFixed(1)

    if (data.error) {
      statusEl.textContent = 'Failed after ' + seconds + 's'
      out.innerHTML = '<div class="err">' + esc(data.error) + '</div>'
      return
    }

    const withSku = data.items.filter(i => i.sku)
    const mapped = data.items.filter(i => i.mapped)
    const drift = data.items.filter(i => i.master !== null && i.master !== i.quantity)

    statusEl.textContent = 'Loaded in ' + seconds + 's'

    out.innerHTML =
      '<div class="summary">' +
        stat(data.total, 'variants') +
        stat(withSku.length, 'with SKU') +
        stat(mapped.length, 'mapped') +
        stat(drift.length, 'differ from master') +
      '</div>' +
      '<div class="scroll"><table><thead><tr>' +
        '<th>SKU</th><th>Qty</th><th>Master</th><th>Mapped</th><th>Title</th>' +
      '</tr></thead><tbody>' +
      data.items.map(row =>
        '<tr>' +
          '<td>' + (row.sku ? esc(row.sku) : '<span class="nosku">no SKU</span>') + '</td>' +
          '<td>' + esc(row.quantity ?? '–') + '</td>' +
          '<td' + (row.master !== null && row.master !== row.quantity ? ' class="drift"' : '') + '>' +
            (row.master === null ? '–' : esc(row.master)) + '</td>' +
          '<td>' + (row.mapped ? '<span class="tag">yes</span>' : '') + '</td>' +
          '<td class="title">' + esc(row.title) + '</td>' +
        '</tr>').join('') +
      '</tbody></table></div>'
  } catch (err) {
    statusEl.textContent = 'Request failed'
    out.innerHTML = '<div class="err">' + esc(err.message) + '</div>'
  } finally {
    buttons.forEach(b => b.disabled = false)
  }
}

function stat(value, label) {
  return '<div class="stat"><b>' + value + '</b><span>' + label + '</span></div>'
}

document.getElementById('shopify').onclick = () => load('shopify')
document.getElementById('etsy').onclick = () => load('etsy')
</script>
</body>
</html>`
