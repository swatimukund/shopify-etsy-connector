/**
 * channels/shopify-writer.ts — Phase 4. The code that can change a real shop.
 *
 * TWO GATES, BOTH CLOSED BY DEFAULT
 *
 * Nothing here runs unless SYNC_ENABLED is true AND the SKU is permitted by
 * ALLOWLIST_SKUS. Both are checked by isWriteAllowed() in config.ts, so the
 * decision lives in one place rather than being re-derived here.
 *
 * ABSOLUTE, NEVER DELTA
 *
 * This sets a quantity to a number. It never adds or subtracts. That is what
 * makes the queue's retries safe: running the same job twice lands on the same
 * answer, and after a network timeout you frequently cannot tell whether the
 * first attempt was applied.
 *
 * WHY IT READS BEFORE WRITING — AND WHY THAT IS NOT A CONTRADICTION
 *
 * Shopify's inventorySetQuantities REQUIRES changeFromQuantity: you must state
 * the value you believe is current, and it refuses if reality has moved. So a
 * read is mandatory, not optional.
 *
 * This does not reintroduce the delta problem. We still send an ABSOLUTE
 * target computed from our own master; the read only supplies the "expected
 * before" value. If someone edits the quantity between our read and our write,
 * Shopify rejects the write rather than silently clobbering their change — the
 * job then retries with a fresh read and converges. That is a safety feature,
 * and it is why the retry must re-read rather than reuse a cached number.
 */

import { randomUUID } from 'node:crypto'
import { config, isWriteAllowed } from '../config.js'
import { shopifyGraphql } from './shopify.js'
import { findMappingBySku } from '../services/store.js'

/** What Shopify currently believes, which the mutation demands we state. */
const READ_QUERY = `
query CurrentQuantity($id: ID!, $loc: ID!) {
  inventoryItem(id: $id) {
    inventoryLevel(locationId: $loc) {
      quantities(names: ["available"]) { name quantity }
    }
  }
}`

/**
 * @idempotent is REQUIRED on this mutation, and is more than a formality.
 *
 * Reuse the same key and Shopify returns the ORIGINAL result rather than
 * applying the change again. That is precisely what a retry after a network
 * timeout needs: when you cannot tell whether the first attempt landed, asking
 * again with the same key is guaranteed safe.
 *
 * So the key must be stable across retries of one logical write, and different
 * between distinct writes — which is why the caller supplies it. The queue
 * passes its job id; the job survives restarts, so even a retry days later
 * carries the same key.
 */
const SET_MUTATION = `
mutation SetInventory($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup {
      createdAt
      reason
      changes { name delta quantityAfterChange }
    }
    userErrors { field message }
  }
}`

export interface WriteResult {
  ok: boolean
  /** True when the write was deliberately not attempted (gated or unmappable). */
  skipped: boolean
  detail: string
}

/**
 * Set a SKU's quantity in Shopify.
 *
 * Returns rather than throws for a gated write: "not allowed yet" is a normal
 * outcome, not an error, and the queue should record it as such rather than
 * retrying it five times.
 */
export async function writeShopifyInventory(
  sku: string,
  quantity: number,
  /** Stable across retries of the same logical write. See SET_MUTATION above. */
  idempotencyKey: string = randomUUID(),
): Promise<WriteResult> {
  const gate = isWriteAllowed(sku)
  if (!gate.allowed) {
    return { ok: false, skipped: true, detail: `not written — ${gate.reason}` }
  }

  const mapping = findMappingBySku(sku)
  if (!mapping?.shopify_inventory_item_id) {
    return { ok: false, skipped: true, detail: `no shopify_inventory_item_id in sku_map for ${sku}` }
  }

  // Shopify holds inventory per location, so a write without one is
  // meaningless. sku_map carries it; config is the fallback.
  const locationId = mapping.shopify_location_id || config.shopify.locationId
  if (!locationId) {
    return {
      ok: false,
      skipped: true,
      detail: 'no location id — set SHOPIFY_LOCATION_ID and re-run map:skus',
    }
  }

  const inventoryItemId = `gid://shopify/InventoryItem/${mapping.shopify_inventory_item_id}`
  const locationGid = `gid://shopify/Location/${locationId}`

  // ---- 1. What does Shopify think right now? -------------------------------
  const read = await shopifyGraphql<{
    inventoryItem: {
      inventoryLevel: { quantities: Array<{ name: string; quantity: number }> } | null
    } | null
  }>(READ_QUERY, { id: inventoryItemId, loc: locationGid })

  const level = read.data?.inventoryItem?.inventoryLevel
  if (!level) {
    // The item is not stocked at this location at all. Writing would be
    // guessing at which location was meant.
    return {
      ok: false,
      skipped: true,
      detail: `${sku} has no inventory level at location ${locationId}`,
    }
  }

  const currentQuantity = level.quantities.find((q) => q.name === 'available')?.quantity
  if (currentQuantity === undefined) {
    return { ok: false, skipped: true, detail: `${sku}: Shopify returned no "available" quantity` }
  }

  // Nothing to do. Worth short-circuiting: it saves an API call and keeps the
  // shop's inventory history free of no-op adjustments.
  if (currentQuantity === quantity) {
    return { ok: true, skipped: false, detail: `shopify ${sku} already ${quantity} — no change needed` }
  }

  // ---- 2. Set it ------------------------------------------------------------
  const body = await shopifyGraphql<{
    inventorySetQuantities: {
      inventoryAdjustmentGroup: { reason?: string } | null
      userErrors: Array<{ field: string[] | null; message: string }>
    }
  }>(SET_MUTATION, {
    key: idempotencyKey,
    input: {
      name: 'available',
      reason: 'correction',
      quantities: [
        {
          inventoryItemId,
          locationId: locationGid,
          quantity,
          // Mandatory. Says "I believe it is currently this" — Shopify refuses
          // if that is no longer true, which prevents us overwriting a change
          // made between the read above and this write.
          changeFromQuantity: currentQuantity,
        },
      ],
    },
  })

  const errors = body.data?.inventorySetQuantities?.userErrors ?? []
  if (errors.length > 0) {
    // Shopify reports refusals here while still answering HTTP 200, so this
    // must be read explicitly or a failed write looks like a success.
    return {
      ok: false,
      skipped: false,
      detail: `shopify rejected: ${errors.map((e) => e.message).join('; ')}`,
    }
  }

  return {
    ok: true,
    skipped: false,
    detail: `set shopify ${sku} to ${quantity} (was ${currentQuantity})`,
  }
}
