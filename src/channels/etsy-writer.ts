/**
 * channels/etsy-writer.ts — Phase 5. The most dangerous file in the project.
 *
 * WHY THIS IS HARDER THAN THE SHOPIFY WRITER
 *
 * Shopify has an endpoint meaning "set this one number". Etsy does not. Its
 * updateListingInventory is a FULL-OBJECT PUT: you send the listing's entire
 * inventory structure, and whatever you send becomes the truth.
 *
 * So anything you omit is not "left alone" — it is DELETED. Send a product
 * without its property_values and you erase a variant. Send an offering
 * without its price and you destroy the price of a live listing.
 *
 * The rule this file follows: GET the current object, change exactly one
 * integer, send everything else back byte-identical.
 *
 * THE PRICE TRAP
 *
 * Etsy's GET returns price as an object — { amount: 4500, divisor: 100,
 * currency_code: "USD" } — but the PUT expects a plain float, 45.00. Send the
 * object back unchanged and Etsy rejects it or, worse, misreads it. Dividing
 * amount by divisor is not an optimisation; it is required, and it is the
 * single most likely thing to go wrong here.
 *
 * Both gates still apply: SYNC_ENABLED and ALLOWLIST_SKUS.
 */

import { isWriteAllowed } from '../config.js'
import { etsyRequest } from './etsy.js'
import { findMappingBySku } from '../services/store.js'
import type { WriteResult } from './shopify-writer.js'

/** What Etsy's GET returns. Only the fields we must preserve or change. */
interface RawPrice {
  amount: number
  divisor: number
  currency_code?: string
}

interface RawOffering {
  offering_id?: number
  quantity: number
  is_enabled: boolean
  price: RawPrice | number
  /**
   * Etsy's processing/readiness profile for this offering.
   *
   * Required on every offering in the PUT — omit it and Etsy rejects the whole
   * request with "All offerings need readiness state". It is easy to miss
   * because nothing about a quantity update suggests it is involved.
   */
  readiness_state_id?: number
}

interface RawPropertyValue {
  property_id: number
  property_name?: string
  scale_id?: number | null
  value_ids?: number[]
  values?: string[]
}

interface RawProduct {
  product_id: number
  sku: string | null
  is_deleted?: boolean
  offerings?: RawOffering[]
  property_values?: RawPropertyValue[]
}

interface RawInventory {
  products: RawProduct[]
  price_on_property?: number[]
  quantity_on_property?: number[]
  sku_on_property?: number[]
  /** Which properties readiness varies on. Dropped = structure changed. */
  readiness_state_on_property?: number[]
}

/**
 * Etsy returns price as {amount, divisor}; the PUT wants a float.
 *
 * 4500/100 -> 45. Guarding against divisor 0 matters because dividing by it
 * would produce Infinity and silently write a nonsense price to a live listing.
 */
function priceToFloat(price: RawPrice | number): number {
  if (typeof price === 'number') return price
  if (!price.divisor) throw new Error(`Etsy price has no divisor: ${JSON.stringify(price)}`)
  return price.amount / price.divisor
}

/**
 * Rebuild the PUT body from the GET response, changing one quantity.
 *
 * Kept as a pure function with no I/O so it can be tested directly — given
 * the risk, being able to assert "everything except that one number survived"
 * without touching Etsy is worth the separation.
 */
export function buildInventoryUpdate(
  current: RawInventory,
  productId: number,
  newQuantity: number,
): { body: Record<string, unknown>; changed: boolean } {
  let changed = false

  const products = (current.products ?? [])
    // A deleted product must not be resurrected by sending it back.
    .filter((product) => !product.is_deleted)
    .map((product) => {
      const isTarget = product.product_id === productId

      const offerings = (product.offerings ?? []).map((offering) => {
        if (isTarget) changed = true
        return {
          // Price is REBUILT, not copied — see the price trap above.
          price: priceToFloat(offering.price),
          // Only the target product's quantity changes. Every other product
          // keeps exactly what it had.
          quantity: isTarget ? newQuantity : offering.quantity,
          is_enabled: offering.is_enabled,
          // Mandatory. Etsy rejects the entire request without it.
          ...(offering.readiness_state_id !== undefined
            ? { readiness_state_id: offering.readiness_state_id }
            : {}),
        }
      })

      return {
        // Etsy requires a string; a null SKU must not become "null".
        sku: product.sku ?? '',
        // Property values define the variant itself. Drop them and the variant
        // structure collapses.
        property_values: (product.property_values ?? []).map((value) => ({
          property_id: value.property_id,
          property_name: value.property_name,
          scale_id: value.scale_id ?? null,
          value_ids: value.value_ids ?? [],
          values: value.values ?? [],
        })),
        offerings,
      }
    })

  return {
    body: {
      products,
      // These three say which properties price/quantity/sku vary on. Omitting
      // them would flatten a multi-variant listing into a single one.
      price_on_property: current.price_on_property ?? [],
      quantity_on_property: current.quantity_on_property ?? [],
      sku_on_property: current.sku_on_property ?? [],
      readiness_state_on_property: current.readiness_state_on_property ?? [],
    },
    changed,
  }
}

/**
 * Set a SKU's quantity on Etsy.
 *
 * @param logBody called with the exact request body before sending. The build
 *   plan asks for this deliberately: when a PUT can wipe a listing, the last
 *   thing you want is to be guessing afterwards what was sent.
 */
export async function writeEtsyInventory(
  sku: string,
  quantity: number,
  logBody: (body: string) => void = () => {},
): Promise<WriteResult> {
  const gate = isWriteAllowed(sku)
  if (!gate.allowed) {
    return { ok: false, skipped: true, detail: `not written — ${gate.reason}` }
  }

  const mapping = findMappingBySku(sku)
  if (!mapping?.etsy_listing_id || !mapping.etsy_product_id) {
    return { ok: false, skipped: true, detail: `no etsy ids in sku_map for ${sku}` }
  }

  const listingId = mapping.etsy_listing_id
  const productId = Number(mapping.etsy_product_id)

  // STEP 1 — read the current object. This is the one place the project reads
  // a channel before writing, and it is not to check the quantity: it is
  // because the PUT requires the whole structure back.
  const current = await etsyRequest<RawInventory>(
    `/listings/${listingId}/inventory`,
    `etsy get inventory ${listingId}`,
  )

  // STEP 2 — change exactly one number.
  const { body, changed } = buildInventoryUpdate(current, productId, quantity)

  if (!changed) {
    // The product id in sku_map is not in this listing any more. Writing the
    // body anyway would be writing a structure we did not intend.
    return {
      ok: false,
      skipped: true,
      detail: `product_id ${productId} not found in listing ${listingId} — re-run map:skus`,
    }
  }

  const serialised = JSON.stringify(body)
  logBody(serialised)

  // STEP 3 — send everything back.
  await etsyRequest(
    `/listings/${listingId}/inventory`,
    `etsy put inventory ${listingId}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: serialised,
    },
  )

  return { ok: true, skipped: false, detail: `set etsy ${sku} (listing ${listingId}) to ${quantity}` }
}
