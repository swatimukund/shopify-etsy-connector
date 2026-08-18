/**
 * channels/etsy.ts — reading the Etsy catalogue.
 *
 * WHY THIS COSTS MORE CALLS THAN THE SHOPIFY SIDE
 *
 * Etsy splits the data across two endpoints. The listings endpoint gives ids
 * and titles but NOT per-variant SKUs, which live one level deeper inside each
 * listing's inventory. So this is one call per page of listings, plus one call
 * per listing.
 *
 * READ ONLY. The Phase 5 writer is the harder one — Etsy's update is a
 * full-object PUT, so it must GET, change one number, and send everything else
 * back untouched.
 */

import { config, etsyApiKeyHeader } from '../config.js'
import { HttpError, requestJson, sleep } from '../lib/http.js'
import { getEtsyAccessToken, invalidateEtsyToken } from '../services/etsy-token.js'

/** Etsy's maximum page size for listings. */
const PAGE_SIZE = 100

/**
 * Gap between per-listing inventory calls.
 *
 * Etsy allows roughly 10 requests/second. 120ms keeps us near 8/s — under the
 * ceiling with room to spare, because being throttled costs far more time than
 * pacing does.
 */
const PACE_MS = 120

async function headers(): Promise<Record<string, string>> {
  return {
    // Some Etsy apps need "keystring:shared_secret" here rather than the bare
    // keystring; config decides based on whether a secret is configured.
    'x-api-key': etsyApiKeyHeader(),
    // Refreshed automatically when it has expired, so a long-running process
    // never has to be restarted just because an hour passed.
    Authorization: `Bearer ${await getEtsyAccessToken()}`,
  }
}

/**
 * Etsy's failures need translating, because its error text often names the
 * wrong culprit — an expired token produces a complaint about the shared
 * secret, since Etsy discards the dead Bearer header and falls back to
 * app-level auth before objecting to *that* credential.
 */
/**
 * Any Etsy call, with token refresh and error translation.
 *
 * Exported so the Phase 5 writer gets the identical handling — a PUT is just
 * as likely to meet an expired token as a GET, and duplicating this logic is
 * how the two drift apart.
 */
export async function etsyRequest<T>(
  path: string,
  label: string,
  init: RequestInit = {},
  isRetry = false,
): Promise<T> {
  try {
    return await requestJson<T>(
      `${config.etsy.baseUrl}${path}`,
      { ...init, headers: { ...(await headers()), ...(init.headers ?? {}) } },
      { label },
    )
  } catch (err) {
    // A token can expire mid-run — a full catalogue read takes minutes, and
    // the hour can elapse partway. Refresh once and retry rather than failing
    // work that was nearly done.
    //
    // Etsy answers 403 "Shared secret is required" for a rejected Bearer token
    // as well as 401, because it falls back to app-level auth and then
    // complains about THAT credential. Both mean "your token was not accepted".
    const rejected =
      err instanceof HttpError &&
      (err.status === 401 || (err.status === 403 && err.body.includes('Shared secret')))

    if (rejected && !isRetry && (config.etsy.refreshToken || config.etsy.token)) {
      invalidateEtsyToken()
      return etsyRequest<T>(path, label, init, true)
    }

    if (err instanceof HttpError && err.status === 401) {
      throw new Error(
        'Etsy returned 401 and refreshing did not help.\n' +
          '  → npm run etsy:auth     then update ETSY_TOKEN / ETSY_REFRESH_TOKEN in .env',
      )
    }
    if (err instanceof HttpError && err.status === 403 && err.body.includes('Shared secret')) {
      throw new Error(
        'Etsy returned 403 — it did not accept the Bearer token.\n' +
          '\n' +
          '  Most likely the token EXPIRED. Etsy access tokens last 1 hour.\n' +
          '    → npm run etsy:auth     then update ETSY_TOKEN in .env\n' +
          '\n' +
          '  If the token is fresh, check ETSY_SHARED_SECRET is set in .env —\n' +
          '  some apps require "keystring:shared_secret" in the x-api-key header.',
      )
    }
    if (err instanceof HttpError && err.status === 403 && err.body.includes('scope')) {
      throw new Error(
        `Etsy returned 403 — a scope is missing:\n  ${err.body}\n\n` +
          '  Scopes are fixed when the token is issued, so a new token is needed:\n' +
          `  add the scope to config.etsy.scopes, then → npm run etsy:auth`,
      )
    }
    throw err
  }
}

/** Convenience wrapper for the many read-only calls. */
async function get<T>(path: string, label: string): Promise<T> {
  return etsyRequest<T>(path, label)
}

interface MeResponse {
  user_id?: number
  shop_id?: number
}

interface ShopsResponse {
  results?: Array<{ shop_id: number; shop_name: string }>
  shop_id?: number
}

interface ListingsPage {
  count: number
  results: Array<{ listing_id: number; title: string; quantity?: number }>
}

interface InventoryResponse {
  products: Array<{
    product_id: number
    sku: string | null
    offerings?: Array<{ quantity: number; is_enabled?: boolean }>
  }>
}

export interface EtsyVariant {
  /** Empty string when the variant has no SKU — unmappable. */
  sku: string
  listingId: number
  productId: number
  quantity: number | null
  title: string
}

export interface EtsyCatalogue {
  variants: EtsyVariant[]
  shopId: number
  listingCount: number
  /** Listings whose inventory could not be read; recorded, not fatal. */
  failed: Array<{ listing_id: number; title: string; error: string }>
}

/**
 * Find the shop id without needing it configured.
 *
 * /users/me is the direct route but does not always include shop_id, so fall
 * back to listing the user's shops. Both require the shops_r scope.
 */
/** Cached: the shop id never changes, and the poller asks on every tick. */
let cachedShopId: number | null = null

export async function getEtsyShopId(): Promise<number> {
  if (cachedShopId === null) cachedShopId = await resolveShopId()
  return cachedShopId
}

export interface EtsyTransaction {
  listing_id?: number
  product_id?: number
  sku?: string | null
  quantity?: number
  title?: string
}

export interface EtsyReceipt {
  receipt_id: number
  created_timestamp?: number
  status?: string
  is_paid?: boolean
  transactions?: EtsyTransaction[]
}

/**
 * The most recent orders.
 *
 * Newest first, which is what the poller wants: it only cares about what has
 * happened since it last looked, and anything older has already been recorded
 * in the events table.
 *
 * Requires the transactions_r scope.
 */
export async function fetchRecentReceipts(limit = 25): Promise<EtsyReceipt[]> {
  const shopId = await getEtsyShopId()
  const page = await get<{ count: number; results: EtsyReceipt[] }>(
    `/shops/${shopId}/receipts?limit=${limit}&sort_on=created&sort_order=desc`,
    'etsy receipts',
  )
  return page.results ?? []
}

async function resolveShopId(): Promise<number> {
  const me = await get<MeResponse>('/users/me', 'etsy /users/me')
  if (me.shop_id) return me.shop_id

  if (!me.user_id) throw new Error('Etsy /users/me returned neither shop_id nor user_id')

  const shops = await get<ShopsResponse>(`/users/${me.user_id}/shops`, 'etsy /users/{id}/shops')
  const shopId = shops.results?.[0]?.shop_id ?? shops.shop_id
  if (!shopId) throw new Error('Could not determine your Etsy shop id')
  return shopId
}

export async function fetchEtsyCatalogue(
  onProgress?: (message: string) => void,
): Promise<EtsyCatalogue> {
  const shopId = await resolveShopId()

  // ---------------------------------------------------------------------------
  // Pass 1 — every active listing.
  //
  // Etsy pages by offset, not cursor. That is theoretically racy (a listing
  // added mid-read shifts the window), but it is the only option offered and
  // the exposure is seconds.
  // ---------------------------------------------------------------------------
  const listings: ListingsPage['results'] = []
  let offset = 0
  let total = 0

  for (;;) {
    const page: ListingsPage = await get<ListingsPage>(
      `/shops/${shopId}/listings/active?limit=${PAGE_SIZE}&offset=${offset}`,
      'etsy listings',
    )
    total = page.count
    listings.push(...page.results)
    onProgress?.(`listings ${listings.length}/${total}`)

    if (page.results.length === 0 || listings.length >= total) break
    offset += PAGE_SIZE
    await sleep(PACE_MS)
  }

  // ---------------------------------------------------------------------------
  // Pass 2 — the SKUs, one call per listing.
  // ---------------------------------------------------------------------------
  const variants: EtsyVariant[] = []
  const failed: EtsyCatalogue['failed'] = []

  for (const [index, listing] of listings.entries()) {
    onProgress?.(`inventory ${index + 1}/${listings.length}`)

    try {
      const inventory = await get<InventoryResponse>(
        `/listings/${listing.listing_id}/inventory`,
        `etsy inventory ${listing.listing_id}`,
      )

      for (const product of inventory.products) {
        // A variant can carry several offerings; quantity lives on the first.
        const offering = product.offerings?.[0]
        variants.push({
          sku: product.sku ?? '',
          listingId: listing.listing_id,
          productId: product.product_id,
          quantity: offering?.quantity ?? null,
          title: listing.title,
        })
      }
    } catch (err) {
      // One bad listing must not abandon the whole run.
      failed.push({
        listing_id: listing.listing_id,
        title: listing.title,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    await sleep(PACE_MS)
  }

  return { variants, shopId, listingCount: listings.length, failed }
}
