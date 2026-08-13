/**
 * list-etsy.ts — Phase 1, Etsy side. READ ONLY.
 *
 *   npm run list:etsy
 *
 * Prints every listing variant with sku, listing_id, product_id and quantity.
 * The fetching lives in channels/etsy.ts so the Phase 2 mapper can reuse it;
 * this file only reports.
 */

import { requireCredentials } from '../config.js'
import { fetchEtsyCatalogue } from '../channels/etsy.js'
import { renderTable } from '../lib/table.js'

async function main(): Promise<void> {
  requireCredentials('ETSY_API_KEY', 'ETSY_TOKEN')

  console.log('')
  console.log('  Etsy catalogue')
  console.log('  READ ONLY — nothing is written.')
  console.log('')

  const { variants, shopId, listingCount, failed } = await fetchEtsyCatalogue((message) =>
    process.stdout.write(`\r  fetching… ${message}`),
  )
  process.stdout.write('\r'.padEnd(60) + '\r')

  console.log(`  Shop id: ${shopId}`)
  console.log(`  ${listingCount} active listing(s)`)
  console.log('')

  const sorted = [...variants].sort((a, b) => (a.sku || '~').localeCompare(b.sku || '~'))
  console.log(
    renderTable(
      sorted.map((v) => ({
        sku: v.sku || '(NO SKU)',
        listing_id: v.listingId,
        product_id: v.productId,
        qty: v.quantity,
        title: v.title,
      })),
    ),
  )

  const missing = variants.filter((v) => v.sku === '')

  const counts = new Map<string, number>()
  for (const variant of variants) {
    if (variant.sku) counts.set(variant.sku, (counts.get(variant.sku) ?? 0) + 1)
  }
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1)

  console.log('')
  console.log(`  ${variants.length} variant(s) across ${listingCount} listing(s)`)
  console.log(`  ${counts.size} distinct SKUs`)

  if (missing.length > 0) {
    console.log('')
    console.log(`  ⚠ ${missing.length} variant(s) have NO SKU — unmappable until fixed in Etsy:`)
    console.log(
      renderTable(missing.map((v) => ({ listing_id: v.listingId, title: v.title, qty: v.quantity }))),
    )
  }

  if (duplicates.length > 0) {
    console.log('')
    console.log(`  ⚠ ${duplicates.length} SKU(s) used by more than one variant — ambiguous:`)
    console.log(renderTable(duplicates.map(([sku, n]) => ({ sku, variants: n }))))
  }

  if (failed.length > 0) {
    console.log('')
    console.log(`  ⚠ ${failed.length} listing(s) could not be read:`)
    console.log(renderTable(failed))
  }

  if (missing.length === 0 && duplicates.length === 0 && failed.length === 0) {
    console.log('')
    console.log('  No SKU problems found on the Etsy side.')
  }

  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
