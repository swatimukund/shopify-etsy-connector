/**
 * channels/shopify.ts — reading the Shopify catalogue.
 *
 * Extracted from the Phase 1 script so Phase 2's mapper can reuse it without
 * duplicating pagination and throttle handling. One implementation, two
 * callers.
 *
 * READ ONLY. The writer arrives in Phase 4 as a separate function behind the
 * SYNC_ENABLED kill switch.
 */

import { config } from '../config.js'
import { requestJson, sleep } from '../lib/http.js'

/**
 * Page sizes.
 *
 * Shopify prices a GraphQL query before running it, and nested connections
 * multiply: 25 products each fetching 50 variants already costs a good slice
 * of the 1000-point bucket, which refills at 50/second. Bigger pages mean
 * fewer round trips but more throttling; these are a deliberate middle.
 */
const PRODUCTS_PER_PAGE = 25
const VARIANTS_PER_PRODUCT = 50

/** Wait for the cost bucket to refill to at least this before the next page. */
const COST_FLOOR = 200

const QUERY = `
query ListProducts($cursor: String) {
  products(first: ${PRODUCTS_PER_PAGE}, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges {
      node {
        id
        title
        status
        variants(first: ${VARIANTS_PER_PRODUCT}) {
          pageInfo { hasNextPage }
          edges {
            node {
              id
              sku
              inventoryQuantity
              inventoryItem { id }
            }
          }
        }
      }
    }
  }
}`

interface ThrottleStatus {
  maximumAvailable: number
  currentlyAvailable: number
  restoreRate: number
}

export interface GraphqlResponse<T> {
  data?: T
  errors?: Array<{ message: string; extensions?: { code?: string } }>
  extensions?: { cost?: { throttleStatus?: ThrottleStatus } }
}

interface ProductsPage {
  products: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    edges: Array<{
      node: {
        id: string
        title: string
        status: string
        variants: {
          pageInfo: { hasNextPage: boolean }
          edges: Array<{
            node: {
              id: string
              sku: string | null
              inventoryQuantity: number | null
              inventoryItem: { id: string } | null
            }
          }>
        }
      }
    }>
  }
}

export interface ShopifyVariant {
  /** Empty string when the variant has no SKU — unmappable. */
  sku: string
  productTitle: string
  status: string
  /** Numeric id, not the GID — this is what REST inventory endpoints want. */
  inventoryItemId: string
  quantity: number | null
}

export interface ShopifyCatalogue {
  variants: ShopifyVariant[]
  pages: number
  /** Products with more variants than one page holds — their data is partial. */
  truncatedProducts: number
}

/**
 * Shopify returns HTTP 200 for a FAILED GraphQL query, putting the problem in
 * an `errors` array. A status-only check would read a missing scope as success
 * and hand back an empty catalogue, so this inspects the body.
 *
 * THROTTLED is the one error worth retrying — the query was fine, the bucket
 * was empty.
 */
export async function shopifyGraphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<GraphqlResponse<T>> {
  const url = `https://${config.shopify.store}/admin/api/${config.shopify.apiVersion}/graphql.json`

  for (let attempt = 1; attempt <= 5; attempt++) {
    const body = await requestJson<GraphqlResponse<T>>(
      url,
      {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': config.shopify.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, variables }),
      },
      { label: 'shopify graphql' },
    )

    if (body.errors?.some((e) => e.extensions?.code === 'THROTTLED') && attempt < 5) {
      const waitMs = 1000 * 2 ** (attempt - 1)
      console.warn(`  throttled by cost limit — waiting ${waitMs}ms`)
      await sleep(waitMs)
      continue
    }

    if (body.errors && body.errors.length > 0) {
      throw new Error(
        `Shopify GraphQL error: ${body.errors.map((e) => e.message).join('; ')}\n` +
          `  If this mentions access, the token is missing a scope.`,
      )
    }

    return body
  }

  throw new Error('Shopify: still throttled after 5 attempts')
}

/** 'gid://shopify/InventoryItem/123' → '123'. */
function numericId(gid: string | null | undefined): string {
  if (!gid) return ''
  return gid.split('/').pop() ?? ''
}

/**
 * Fetch every product variant.
 *
 * Cursor pagination, not offsets: each page hands back the cursor for the next
 * one, so items shifting mid-read cannot cause a skip or a duplicate.
 */
export async function fetchShopifyCatalogue(
  onProgress?: (message: string) => void,
): Promise<ShopifyCatalogue> {
  const variants: ShopifyVariant[] = []
  let cursor: string | null = null
  let pages = 0
  let truncatedProducts = 0

  for (;;) {
    pages++

    // Both annotations are load-bearing: `cursor` is assigned from this
    // response and also feeds the request, so without them TypeScript follows
    // the loop back to itself and fails with TS7022.
    const body: GraphqlResponse<ProductsPage> = await shopifyGraphql<ProductsPage>(QUERY, { cursor })
    const products: ProductsPage['products'] | undefined = body.data?.products
    if (!products) throw new Error('Shopify returned no products object')

    for (const edge of products.edges) {
      const product = edge.node
      if (product.variants.pageInfo.hasNextPage) truncatedProducts++

      for (const variantEdge of product.variants.edges) {
        const variant = variantEdge.node
        variants.push({
          sku: variant.sku ?? '',
          productTitle: product.title,
          status: product.status,
          inventoryItemId: numericId(variant.inventoryItem?.id),
          quantity: variant.inventoryQuantity,
        })
      }
    }

    onProgress?.(`page ${pages}, ${variants.length} variants`)

    if (!products.pageInfo.hasNextPage) break
    cursor = products.pageInfo.endCursor

    // Politeness: if the cost bucket is low, wait for it to refill rather than
    // firing the next page and eating a 429.
    const throttle = body.extensions?.cost?.throttleStatus
    if (throttle && throttle.currentlyAvailable < COST_FLOOR) {
      const deficit = COST_FLOOR - throttle.currentlyAvailable
      await sleep(Math.ceil((deficit / throttle.restoreRate) * 1000))
    }
  }

  return { variants, pages, truncatedProducts }
}
