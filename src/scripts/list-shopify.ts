/**
 * list-shopify.ts — Phase 1, Shopify side. READ ONLY.
 *
 *   npm run list:shopify
 *
 * Prints every variant with the three fields the connector needs: sku,
 * inventory_item_id, quantity. The fetching lives in channels/shopify.ts so
 * the Phase 2 mapper can reuse it; this file only reports.
 */

import { config, requireCredentials } from '../config.js'
import { fetchShopifyCatalogue } from '../channels/shopify.js'
import { renderTable } from '../lib/table.js'

async function main(): Promise<void> {
  requireCredentials('SHOPIFY_STORE', 'SHOPIFY_TOKEN')

  console.log('')
  console.log(`  Shopify catalogue — ${config.shopify.store} (API ${config.shopify.apiVersion})`)
  console.log('  READ ONLY — nothing is written.')
  console.log('')

  const { variants, pages, truncatedProducts } = await fetchShopifyCatalogue((message) =>
    process.stdout.write(`\r  fetching… ${message}`),
  )
  process.stdout.write('\r'.padEnd(60) + '\r')

  const sorted = [...variants].sort((a, b) => (a.sku || '~').localeCompare(b.sku || '~'))
  console.log(
    renderTable(
      sorted.map((v) => ({
        sku: v.sku || '(NO SKU)',
        product: v.productTitle,
        status: v.status,
        inventory_item_id: v.inventoryItemId,
        qty: v.quantity,
      })),
    ),
  )

  const missing = variants.filter((v) => v.sku === '')

  // Two variants sharing a SKU makes it ambiguous — a sale could not be
  // attributed to one of them. Phase 2 refuses to map these.
  const counts = new Map<string, number>()
  for (const variant of variants) {
    if (variant.sku) counts.set(variant.sku, (counts.get(variant.sku) ?? 0) + 1)
  }
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1)

  console.log('')
  console.log(`  ${variants.length} variants across ${pages} page(s)`)
  console.log(`  ${counts.size} distinct SKUs`)

  if (missing.length > 0) {
    console.log('')
    console.log(`  ⚠ ${missing.length} variant(s) have NO SKU — unmappable until fixed in Shopify:`)
    console.log(renderTable(missing.map((v) => ({ product: v.productTitle, qty: v.quantity }))))
  }

  if (duplicates.length > 0) {
    console.log('')
    console.log(`  ⚠ ${duplicates.length} SKU(s) used by more than one variant — ambiguous:`)
    console.log(renderTable(duplicates.map(([sku, n]) => ({ sku, variants: n }))))
  }

  if (truncatedProducts > 0) {
    console.log('')
    console.log(`  ⚠ ${truncatedProducts} product(s) have more variants than one page holds —`)
    console.log('    the listing is incomplete for those; variant paging needs adding.')
  }

  if (missing.length === 0 && duplicates.length === 0) {
    console.log('')
    console.log('  No SKU problems found on the Shopify side.')
  }

  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
