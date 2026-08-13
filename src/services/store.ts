/**
 * services/store.ts — the small, boring database operations.
 *
 * Everything here is synchronous, because better-sqlite3 is. That is what
 * makes the transaction in applySale genuinely atomic: there is no await
 * inside it, so nothing can interleave halfway through.
 */

import { getDb } from '../db/index.js'

export type Channel = 'shopify' | 'etsy'
export type SyncResult = 'ok' | 'error' | 'shadow' | 'skipped'

// ---------------------------------------------------------------------------
// events — idempotency
// ---------------------------------------------------------------------------

/**
 * Record that an event arrived. Returns false if we have seen it before.
 *
 * THIS IS THE DUPLICATE DEFENCE, and it deliberately relies on the database
 * rather than on an if-statement. Both channels retry webhooks when they do
 * not get a fast 200, so the same order WILL arrive twice. A check like
 * "SELECT then INSERT" has a window between the two where a second delivery
 * can slip through; a PRIMARY KEY has no such window.
 *
 * ON CONFLICT DO NOTHING turns the collision into a row count of zero instead
 * of an exception, which is exactly the signal we want.
 */
export function recordEvent(eventId: string, channel: Channel, payload: string): boolean {
  const info = getDb()
    .prepare(
      `INSERT INTO events (event_id, channel, payload)
       VALUES (?, ?, ?)
       ON CONFLICT(event_id) DO NOTHING`,
    )
    .run(eventId, channel, payload)

  return info.changes === 1
}

/** Mark an event as fully handled. A row with no processed_at means we died
 *  partway through — worth investigating, which is why we do not set it up
 *  front. */
export function markEventProcessed(eventId: string): void {
  getDb()
    .prepare(`UPDATE events SET processed_at = datetime('now') WHERE event_id = ?`)
    .run(eventId)
}

// ---------------------------------------------------------------------------
// sync_log — the audit trail
// ---------------------------------------------------------------------------

export interface SyncLogEntry {
  sku: string | null
  channel: Channel | null
  /** The ABSOLUTE quantity intended, never a delta. */
  intendedQuantity: number | null
  result: SyncResult
  detail: string
}

/**
 * Write one line of history.
 *
 * Every decision lands here, including the ones that wrote nothing. In shadow
 * mode this table fills with result='shadow' rows, and comparing them against
 * what you did by hand is how you earn the confidence to flip SYNC_ENABLED.
 */
export function logSync(entry: SyncLogEntry): void {
  getDb()
    .prepare(
      `INSERT INTO sync_log (sku, channel, intended_quantity, result, detail)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(entry.sku, entry.channel, entry.intendedQuantity, entry.result, entry.detail)
}

// ---------------------------------------------------------------------------
// sku_map — the join between the two worlds
// ---------------------------------------------------------------------------

export interface SkuMapping {
  sku: string
  shopify_inventory_item_id: string | null
  shopify_location_id: string | null
  etsy_listing_id: string | null
  etsy_product_id: string | null
  active: number
}

export function findMappingBySku(sku: string): SkuMapping | undefined {
  return getDb().prepare(`SELECT * FROM sku_map WHERE sku = ? AND active = 1`).get(sku) as
    | SkuMapping
    | undefined
}

/** Reverse lookup for a Shopify webhook, which gives ids rather than SKUs. */
export function findMappingByShopifyItem(inventoryItemId: string): SkuMapping | undefined {
  return getDb()
    .prepare(`SELECT * FROM sku_map WHERE shopify_inventory_item_id = ? AND active = 1`)
    .get(inventoryItemId) as SkuMapping | undefined
}

/** Reverse lookup for an Etsy event. */
export function findMappingByEtsyProduct(productId: string): SkuMapping | undefined {
  return getDb()
    .prepare(`SELECT * FROM sku_map WHERE etsy_product_id = ? AND active = 1`)
    .get(productId) as SkuMapping | undefined
}

// ---------------------------------------------------------------------------
// stock — the source of truth
// ---------------------------------------------------------------------------

export function getStock(sku: string): number | null {
  const row = getDb().prepare(`SELECT quantity FROM stock WHERE sku = ?`).get(sku) as
    | { quantity: number }
    | undefined
  return row?.quantity ?? null
}

/** Set an absolute quantity. Used by seeding and by manual correction. */
export function setStock(sku: string, quantity: number): void {
  getDb()
    .prepare(
      `INSERT INTO stock (sku, quantity, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(sku) DO UPDATE SET
         quantity   = excluded.quantity,
         updated_at = datetime('now')`,
    )
    .run(sku, quantity)
}

export function countStockRows(): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM stock`).get() as { n: number }).n
}
