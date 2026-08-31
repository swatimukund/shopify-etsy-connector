/**
 * services/etsy-poller.ts — Flow A, without webhooks.
 *
 * WHY POLLING RATHER THAN A WEBHOOK
 *
 * Etsy's v3 API publishes no general webhook mechanism. Shopify will phone you
 * when an order arrives; Etsy will not. So the only way to notice an Etsy sale
 * is to ask, repeatedly.
 *
 * That asymmetry matters more than it sounds. Shopify is where you manage
 * stock by hand, so a Shopify sale is the one you are most likely to catch
 * yourself. An ETSY sale is the one that quietly leaves a saree listed on
 * Shopify — which makes this poller the more valuable half of the pair, even
 * though it is the cruder mechanism.
 *
 * HOW IT AVOIDS DOUBLE-COUNTING
 *
 * It does not track "where it got to". It simply asks for the most recent
 * receipts every tick and hands each one to the same events-table idempotency
 * check the webhooks use. Anything already recorded is skipped.
 *
 * That is deliberate: a cursor is state that can be lost, corrupted, or moved
 * past an order during a crash. The events table is the memory that already
 * has to be right for retried webhooks, so reusing it means one mechanism to
 * trust instead of two.
 *
 * The cost is re-reading a handful of receipts each poll. At one shop's volume
 * that is nothing.
 */

import { fetchRecentReceipts, type EtsyReceipt } from '../channels/etsy.js'
import { getDb } from '../db/index.js'
import { applySale } from './apply-sale.js'
import { markEventProcessed, recordEvent } from './store.js'

/**
 * How often to look.
 *
 * 60 seconds is a deliberate middle. Etsy allows ~10 requests/second and
 * 10,000/day; one call a minute is 1,440 — a fraction of that. Faster polling
 * would shrink the double-sell window further, but the reconciliation sweep
 * already catches whatever slips, and hammering the API has its own costs.
 */
export const DEFAULT_INTERVAL_MS = 60_000

/** When the poller last completed a pass — proof of life for /health. */
let lastPollAt: string | null = null

export function getLastPollAt(): string | null {
  return lastPollAt
}

export interface PollOutcome {
  receiptsSeen: number
  newReceipts: number
  linesApplied: number
  skipped: number
  /** True when this run only established a baseline and applied nothing. */
  baseline: boolean
  errors: string[]
}

/** Only orders that have actually been paid for should move inventory. */
function isPaid(receipt: EtsyReceipt): boolean {
  if (receipt.is_paid === true) return true
  const status = (receipt.status ?? '').toLowerCase()
  return status === 'paid' || status === 'completed'
}

/**
 * One pass. Safe to call as often as you like — repeated calls over the same
 * receipts do nothing, because the events table has seen them.
 */
export async function pollEtsyOnce(log: (message: string) => void = () => {}): Promise<PollOutcome> {
  const outcome: PollOutcome = {
    receiptsSeen: 0,
    newReceipts: 0,
    linesApplied: 0,
    skipped: 0,
    baseline: false,
    errors: [],
  }

  const receipts = await fetchRecentReceipts(25)
  outcome.receiptsSeen = receipts.length

  // THE FIRST POLL MUST NOT REPLAY HISTORY.
  //
  // Etsy gives no "everything since X" query, so we ask for the most recent
  // receipts every time. On a fresh database that means a pile of orders from
  // days or weeks ago, all of which look new — and applying them would
  // decrement the master for sales that were already reflected in the channel
  // quantities the stock table was seeded from. A saree sold last month would
  // be subtracted again today.
  //
  // So the first run RECORDS those receipts without acting on them,
  // establishing "everything up to here is already accounted for". Only
  // genuinely subsequent orders move inventory.
  const isFirstRun =
    (getDb().prepare(`SELECT COUNT(*) AS n FROM events WHERE channel = 'etsy'`).get() as {
      n: number
    }).n === 0

  if (isFirstRun && receipts.length > 0) {
    lastPollAt = new Date().toISOString()
    outcome.baseline = true
    for (const receipt of receipts) {
      const eventId = `etsy:${receipt.receipt_id}`
      if (recordEvent(eventId, 'etsy', JSON.stringify(receipt))) {
        markEventProcessed(eventId)
        outcome.newReceipts++
      }
    }
    log(
      `etsy poll: FIRST RUN — recorded ${outcome.newReceipts} existing receipt(s) as a ` +
        `baseline without applying them. Later orders will be processed normally.`,
    )
    return outcome
  }

  // Oldest first, so that if two orders touch the same SKU they are applied in
  // the order they actually happened.
  for (const receipt of [...receipts].reverse()) {
    if (!isPaid(receipt)) continue

    const eventId = `etsy:${receipt.receipt_id}`

    // The same guard the webhooks use. A receipt seen on a previous tick — or
    // delivered through the webhook endpoint by a relay — is skipped here.
    if (!recordEvent(eventId, 'etsy', JSON.stringify(receipt))) continue

    outcome.newReceipts++

    try {
      for (const transaction of receipt.transactions ?? []) {
        if (!transaction.sku) {
          // Common: 13 of your Etsy listings have no SKU. Nothing to map to.
          outcome.skipped++
          continue
        }

        const result = applySale(transaction.sku, transaction.quantity ?? 1, 'etsy')
        if (result.applied) outcome.linesApplied++
        else outcome.skipped++
      }

      markEventProcessed(eventId)
      log(`etsy receipt ${receipt.receipt_id} processed`)
    } catch (err) {
      // Leave processed_at NULL so the row stands out as "arrived but never
      // finished" — the same signal a crashed webhook leaves.
      const message = err instanceof Error ? err.message : String(err)
      outcome.errors.push(`receipt ${receipt.receipt_id}: ${message}`)
      log(`etsy receipt ${receipt.receipt_id} FAILED: ${message}`)
    }
  }

  lastPollAt = new Date().toISOString()
  return outcome
}

export interface Poller {
  stop: () => void
}

/**
 * Start polling on an interval.
 *
 * A failed tick is logged and the loop continues — Etsy being briefly
 * unreachable must not stop the connector noticing tomorrow's orders. The next
 * tick simply re-reads the same receipts.
 */
export function startEtsyPoller(
  log: (message: string) => void,
  intervalMs: number = DEFAULT_INTERVAL_MS,
): Poller {
  let running = true
  let timer: NodeJS.Timeout | null = null
  let busy = false

  const tick = async (): Promise<void> => {
    if (!running || busy) return
    busy = true

    try {
      const outcome = await pollEtsyOnce(log)
      if (outcome.newReceipts > 0) {
        log(
          `etsy poll: ${outcome.newReceipts} new receipt(s), ` +
            `${outcome.linesApplied} line(s) applied, ${outcome.skipped} skipped`,
        )
      }
      for (const error of outcome.errors) log(`etsy poll error: ${error}`)
    } catch (err) {
      // Includes an expired token that could not be refreshed, and Etsy being
      // down. Neither is fatal to the connector as a whole.
      log(`etsy poll failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      busy = false
      if (running) timer = setTimeout(() => void tick(), intervalMs)
    }
  }

  // Wait one interval before the first poll, so a boot loop cannot hammer Etsy.
  timer = setTimeout(() => void tick(), intervalMs)

  return {
    stop: () => {
      running = false
      if (timer) clearTimeout(timer)
    },
  }
}
