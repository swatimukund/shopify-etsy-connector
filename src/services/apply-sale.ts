/**
 * services/apply-sale.ts — the one engine both sale flows funnel into.
 *
 * Flow A (Etsy sale) and Flow B (Shopify sale) differ only in how they receive
 * and decode an event. Once a SKU and a quantity have been extracted, the
 * decision is identical: decrement the master, then tell every OTHER channel
 * the new absolute quantity.
 *
 * Two thin adapters, one engine. That is also what makes a third channel
 * (Amazon Handmade, wholesale) nearly free later — it becomes another entry in
 * the fan-out, with no change here.
 *
 * WHY THE SOURCE CHANNEL IS EXCLUDED
 *
 * The channel the sale came from already knows about it — it is the one that
 * decremented and told us. Writing back risks a feedback loop where our write
 * triggers an inventory webhook, which we treat as news, which triggers
 * another write.
 */

import { getDb } from '../db/index.js'
import { enqueue } from './queue.js'
import { findMappingBySku, getStock, logSync, setStock, type Channel } from './store.js'

const ALL_CHANNELS: Channel[] = ['shopify', 'etsy']

export interface SaleOutcome {
  sku: string
  applied: boolean
  previousQuantity: number | null
  newQuantity: number | null
  enqueued: Channel[]
  reason?: string
}

/**
 * Apply one sold line item.
 *
 * @param sku            the SKU that sold
 * @param soldQuantity   how many
 * @param sourceChannel  where the sale happened — excluded from the fan-out
 */
export function applySale(sku: string, soldQuantity: number, sourceChannel: Channel): SaleOutcome {
  const db = getDb()

  // The whole decision runs in one transaction. Without it, a crash between
  // "decrement stock" and "enqueue the writes" would leave the master reduced
  // while no channel is ever told — silent oversell.
  //
  // better-sqlite3 is synchronous, so there is no await inside here and
  // nothing can interleave.
  const run = db.transaction((): SaleOutcome => {
    const mapping = findMappingBySku(sku)

    if (!mapping) {
      // Not an error — most SKUs are not cross-listed. But it IS worth
      // recording, because a SKU you expected to be mapped silently doing
      // nothing is exactly the bug that hides until it matters.
      logSync({
        sku,
        channel: sourceChannel,
        intendedQuantity: null,
        result: 'skipped',
        detail: `no active sku_map entry — sale on ${sourceChannel} not propagated`,
      })
      return { sku, applied: false, previousQuantity: null, newQuantity: null, enqueued: [], reason: 'unmapped' }
    }

    const current = getStock(sku)

    if (current === null) {
      // We cannot compute an absolute target without knowing the master's
      // value, and guessing would be worse than doing nothing. Seed the stock
      // table first: npm run seed:stock
      logSync({
        sku,
        channel: sourceChannel,
        intendedQuantity: null,
        result: 'skipped',
        detail: 'no stock row — run `npm run seed:stock` before trusting sync',
      })
      return { sku, applied: false, previousQuantity: null, newQuantity: null, enqueued: [], reason: 'no-stock-row' }
    }

    // Clamp at zero. The schema's CHECK (quantity >= 0) would otherwise reject
    // the write and throw — and for a quantity-1 saree sold twice in the same
    // few seconds, arriving here twice is precisely the scenario to survive.
    const next = Math.max(0, current - soldQuantity)

    if (current - soldQuantity < 0) {
      logSync({
        sku,
        channel: sourceChannel,
        intendedQuantity: next,
        result: 'error',
        detail: `oversold: stock was ${current}, sale was ${soldQuantity} — clamped to 0. Likely a double-sell.`,
      })
    }

    setStock(sku, next)

    // Fan out to every channel except the source, as an ABSOLUTE quantity.
    const enqueued: Channel[] = []
    for (const channel of ALL_CHANNELS) {
      if (channel === sourceChannel) continue

      // Skip a channel this SKU is not actually listed on.
      const listed =
        channel === 'shopify' ? mapping.shopify_inventory_item_id : mapping.etsy_listing_id
      if (!listed) continue

      enqueue(sku, channel, next)
      enqueued.push(channel)
    }

    logSync({
      sku,
      channel: sourceChannel,
      intendedQuantity: next,
      result: 'shadow',
      detail:
        `sale of ${soldQuantity} on ${sourceChannel}: ${current} → ${next}; ` +
        `queued ${enqueued.length ? enqueued.join(', ') : 'nothing'}`,
    })

    return { sku, applied: true, previousQuantity: current, newQuantity: next, enqueued }
  })

  return run()
}
