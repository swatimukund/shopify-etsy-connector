/**
 * services/reconcile.ts — Phase 6. The safety net.
 *
 * WHY THIS MATTERS MORE THAN THE WEBHOOKS
 *
 * Webhooks handle the events you know about. This handles everything else:
 * a delivery that never arrived, a manual edit in either admin, an Etsy sale
 * the poller missed while the token was broken, a bug in this very codebase.
 *
 * Production integrations live or die on this loop, and it is the part most
 * tutorials skip. Without it, every small failure is permanent and invisible;
 * with it, the system converges back on the truth within one sweep.
 *
 * WHAT IT DOES, AND DOES NOT, DO
 *
 * It READS both channels, compares them to the local master, and records every
 * disagreement. It does not correct anything — auto-correction is a policy
 * decision (master-wins vs latest-edit-wins) that should be made deliberately
 * once you have watched the mismatches for a while, not switched on by default.
 *
 * Enqueuing corrections would also be pointless in shadow mode: the queue
 * would log them and write nothing.
 */

import { fetchShopifyCatalogue } from '../channels/shopify.js'
import { fetchEtsyCatalogue } from '../channels/etsy.js'
import { getDb } from '../db/index.js'
import { logSync } from './store.js'

/** Every 15 minutes, per the build plan. */
export const DEFAULT_SWEEP_MS = 15 * 60 * 1000

export interface Drift {
  sku: string
  channel: 'shopify' | 'etsy'
  master: number
  channelQuantity: number | null
}

export interface SweepResult {
  checked: number
  drift: Drift[]
  errors: string[]
  ranAt: string
}

/** Kept in memory so /status can show the last sweep without re-running one. */
let lastSweep: SweepResult | null = null

/**
 * When the sweep last COMPLETED, drift or not.
 *
 * Distinct from lastSweep, which only tells you what the last run found. A
 * silent connector and a dead one look identical without this: the sweep says
 * nothing when everything agrees, which is most of the time.
 */
let lastSweepAt: string | null = null

export function getLastSweepAt(): string | null {
  return lastSweepAt
}

export function getLastSweep(): SweepResult | null {
  return lastSweep
}

/**
 * Compare both channels against the master.
 *
 * Only mapped SKUs are checked — an unmapped SKU has no counterpart to
 * disagree with, and the mapping report already covers those.
 */
export async function reconcileOnce(log: (message: string) => void = () => {}): Promise<SweepResult> {
  const db = getDb()
  const result: SweepResult = { checked: 0, drift: [], errors: [], ranAt: new Date().toISOString() }

  const master = new Map<string, number>(
    (
      db
        .prepare(
          `SELECT s.sku AS sku, s.quantity AS quantity
             FROM stock s
             JOIN sku_map m ON m.sku = s.sku AND m.active = 1`,
        )
        .all() as Array<{ sku: string; quantity: number }>
    ).map((row) => [row.sku, row.quantity]),
  )

  if (master.size === 0) {
    log('reconcile: nothing mapped and seeded yet')
    lastSweep = result
    lastSweepAt = new Date().toISOString()
    return result
  }

  // Read both channels. One being down must not stop the other being checked —
  // partial information beats none when you are looking for drift.
  const channelQuantities = new Map<string, { shopify?: number | null; etsy?: number | null }>()

  try {
    const shopify = await fetchShopifyCatalogue()
    for (const variant of shopify.variants) {
      if (!variant.sku || !master.has(variant.sku)) continue
      const entry = channelQuantities.get(variant.sku) ?? {}
      entry.shopify = variant.quantity
      channelQuantities.set(variant.sku, entry)
    }
  } catch (err) {
    result.errors.push(`shopify: ${err instanceof Error ? err.message : String(err)}`)
  }

  try {
    const etsy = await fetchEtsyCatalogue()
    for (const variant of etsy.variants) {
      if (!variant.sku || !master.has(variant.sku)) continue
      const entry = channelQuantities.get(variant.sku) ?? {}
      entry.etsy = variant.quantity
      channelQuantities.set(variant.sku, entry)
    }
  } catch (err) {
    result.errors.push(`etsy: ${err instanceof Error ? err.message : String(err)}`)
  }

  for (const [sku, expected] of master) {
    result.checked++
    const actual = channelQuantities.get(sku)
    if (!actual) continue

    for (const channel of ['shopify', 'etsy'] as const) {
      const quantity = actual[channel]
      // undefined means the channel was unreachable or does not list this SKU;
      // that is not drift, it is an absence of information.
      if (quantity === undefined || quantity === null) continue

      if (quantity !== expected) {
        result.drift.push({ sku, channel, master: expected, channelQuantity: quantity })

        const detail = `DRIFT: ${channel} has ${quantity}, master says ${expected}`

        // Log a drift only when it is NEW or has CHANGED.
        //
        // The sweep runs every 15 minutes, and drift usually persists until a
        // human fixes it — so logging unconditionally produced 57 identical
        // rows for one unresolved problem overnight. That buries the entries
        // that matter in exactly the table you read to decide whether the
        // connector is behaving.
        //
        // Comparing against the last recorded drift for this sku+channel means
        // one row when it appears, another if the numbers move, and nothing
        // while it simply persists. The condition is still visible every
        // sweep via /status, which reports current state rather than history.
        const previous = getDb()
          .prepare(
            `SELECT detail FROM sync_log
              WHERE sku = ? AND channel = ? AND detail LIKE 'DRIFT:%'
              ORDER BY id DESC LIMIT 1`,
          )
          .get(sku, channel) as { detail: string } | undefined

        if (previous?.detail !== detail) {
          logSync({ sku, channel, intendedQuantity: expected, result: 'error', detail })
        }
      }
    }
  }

  lastSweep = result
  lastSweepAt = new Date().toISOString()

  // A heartbeat even when nothing is wrong. 96 lines a day is a small price
  // for being able to answer "is it still running?" from the logs alone.
  log(`reconcile: ${result.checked} SKU(s) checked, ${result.drift.length} mismatch(es)`)

  return result
}

export interface Sweeper {
  stop: () => void
}

/**
 * Run the sweep on a schedule.
 *
 * setInterval rather than node-cron: the requirement is "every 15 minutes",
 * not a calendar expression, and this needs no dependency. Swap it for cron
 * the day you want "every weekday at 9am".
 */
export function startReconciliation(
  log: (message: string) => void,
  intervalMs: number = DEFAULT_SWEEP_MS,
): Sweeper {
  let running = true
  let timer: NodeJS.Timeout | null = null
  let busy = false

  const tick = async (): Promise<void> => {
    if (!running || busy) return
    busy = true
    try {
      await reconcileOnce(log)
    } catch (err) {
      log(`reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      busy = false
      if (running) timer = setTimeout(() => void tick(), intervalMs)
    }
  }

  // A full sweep reads both catalogues, which on the Etsy side is one call per
  // listing. Waiting one interval keeps boot cheap and avoids a restart loop
  // hammering both APIs.
  timer = setTimeout(() => void tick(), intervalMs)

  return {
    stop: () => {
      running = false
      if (timer) clearTimeout(timer)
    },
  }
}
