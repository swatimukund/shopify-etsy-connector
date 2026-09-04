/**
 * channels/shopify-writer.ts — Phase 4. The first code that can change a
 * real shop.
 *
 * TWO GATES, BOTH CLOSED BY DEFAULT
 *
 * Nothing here runs unless SYNC_ENABLED is true AND the SKU appears in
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
 * Shopify's `inventorySetQuantities` with `ignoreCompareQuantity: true` is
 * exactly that — "make it this number", regardless of what is there now.
 */

import { config, isWriteAllowed } from '../config.js'
import { shopifyGraphql } from './shopify.js'
import { findMappingBySku } from '../services/store.js'

const SET_MUTATION = `
mutation SetInventory($input: InventorySetQuantitiesInput!) {
  inventorySetQuantities(input: $input) {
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
  /** True when the write was deliberately not attempted (gated). */
  skipped: boolean
  detail: string
}

/**
 * Set a SKU's quantity in Shopify.
 *
 * Returns rather than throws for a gated write: "not allowed yet" is a normal
 * outcome in shadow mode, not an error, and the queue should record it as
 * such rather than retrying it five times.
 */
export async function writeShopifyInventory(sku: string, quantity: number): Promise<WriteResult> {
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

  const body = await shopifyGraphql<{
    inventorySetQuantities: {
      inventoryAdjustmentGroup: { reason?: string } | null
      userErrors: Array<{ field: string[] | null; message: string }>
    }
  }>(SET_MUTATION, {
    input: {
      name: 'available',
      reason: 'correction',
      // "Set it to this, whatever it is now."
      //
      // Each quantity item may carry an optional changeFromQuantity, which
      // makes the write conditional: Shopify refuses if the current value is
      // not what you claim. That is optimistic locking — useful when the
      // caller's number is a guess, wrong for a master-wins connector whose
      // whole design is that IT holds the truth.
      //
      // Omitting it is therefore deliberate, and is what makes the write
      // unconditional and idempotent.
      //
      // An earlier version passed ignoreCompareQuantity: true, which the API
      // rejected outright — that field does not exist on this input. It was
      // caught by write:test before a real sale ever depended on it.
      quantities: [
        {
          inventoryItemId: `gid://shopify/InventoryItem/${mapping.shopify_inventory_item_id}`,
          locationId: `gid://shopify/Location/${locationId}`,
          quantity,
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

  return { ok: true, skipped: false, detail: `set shopify ${sku} to ${quantity}` }
}
