/**
 * seed-stock.ts — give the master its starting values.
 *
 *   npm run seed:stock                 → from Shopify (default)
 *   npm run seed:stock -- --from=etsy  → from Etsy instead
 *   npm run seed:stock -- --dry-run    → show what would change
 *
 * WHY THIS IS A SEPARATE, DELIBERATE STEP
 *
 * The stock table is the source of truth, and applySale computes an absolute
 * quantity from it. With no row for a SKU there is nothing to decrement, so
 * the engine refuses to act rather than guess — which is correct, but only
 * useful if something puts the first numbers in.
 *
 * That something is this script, and it is intentionally manual. Seeding means
 * declaring "this channel is right, today". Doing that implicitly, on the fly,
 * during a sale, would bake a guess into your master at the worst moment.
 *
 * Only mapped SKUs are seeded. An unmapped SKU has nothing to sync with.
 */

import { requireCredentials } from '../config.js'
import { fetchShopifyCatalogue } from '../channels/shopify.js'
import { fetchEtsyCatalogue } from '../channels/etsy.js'
import { closeDb, getDb } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'
import { getStock, setStock } from '../services/store.js'
import { renderTable } from '../lib/table.js'

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run')
  const fromEtsy = process.argv.includes('--from=etsy')
  const source = fromEtsy ? 'etsy' : 'shopify'

  requireCredentials(
    ...(fromEtsy ? ['ETSY_API_KEY', 'ETSY_TOKEN'] : ['SHOPIFY_STORE', 'SHOPIFY_TOKEN']),
  )

  runMigrations()
  const db = getDb()

  const mapped = db.prepare(`SELECT sku FROM sku_map WHERE active = 1`).all() as Array<{ sku: string }>
  const mappedSkus = new Set(mapped.map((row) => row.sku))

  console.log('')
  console.log(`  Seeding stock from ${source.toUpperCase()}`)
  console.log(dryRun ? '  DRY RUN — nothing will be written.' : '  Writes to the stock table.')
  console.log(`  ${mappedSkus.size} mapped SKU(s) to consider`)
  console.log('')

  if (mappedSkus.size === 0) {
    console.log('  sku_map is empty — run `npm run map:skus` first.')
    console.log('')
    return
  }

  // Read the chosen channel's current quantities.
  const quantities = new Map<string, number | null>()

  if (fromEtsy) {
    const catalogue = await fetchEtsyCatalogue((m) => process.stdout.write(`\r  etsy… ${m}`))
    process.stdout.write('\r'.padEnd(60) + '\r')
    for (const variant of catalogue.variants) {
      if (variant.sku) quantities.set(variant.sku, variant.quantity)
    }
  } else {
    const catalogue = await fetchShopifyCatalogue((m) => process.stdout.write(`\r  shopify… ${m}`))
    process.stdout.write('\r'.padEnd(60) + '\r')
    for (const variant of catalogue.variants) {
      if (variant.sku) quantities.set(variant.sku, variant.quantity)
    }
  }

  const rows: Array<Record<string, unknown>> = []
  const toWrite: Array<{ sku: string; quantity: number }> = []

  for (const sku of [...mappedSkus].sort()) {
    const incoming = quantities.get(sku)
    const existing = getStock(sku)

    if (incoming === undefined || incoming === null) {
      rows.push({ sku, current: existing ?? '·', from_channel: '·', action: 'skip — not found' })
      continue
    }

    if (existing === null) {
      rows.push({ sku, current: '·', from_channel: incoming, action: 'seed' })
      toWrite.push({ sku, quantity: incoming })
    } else if (existing !== incoming) {
      // Overwriting an existing master value is a real decision, so it is
      // called out rather than applied quietly.
      rows.push({ sku, current: existing, from_channel: incoming, action: '⚠ overwrite' })
      toWrite.push({ sku, quantity: incoming })
    } else {
      rows.push({ sku, current: existing, from_channel: incoming, action: 'unchanged' })
    }
  }

  console.log(renderTable(rows))

  if (dryRun) {
    console.log('')
    console.log(`  Dry run — ${toWrite.length} row(s) would change. Nothing written.`)
    console.log('')
    return
  }

  // One transaction, so the master is never left half-seeded.
  const writeAll = db.transaction((entries: Array<{ sku: string; quantity: number }>) => {
    for (const entry of entries) setStock(entry.sku, entry.quantity)
  })
  writeAll(toWrite)

  console.log('')
  console.log(`  Wrote ${toWrite.length} stock row(s) from ${source}.`)
  console.log('  The master is now seeded — applySale can compute absolute targets.')
  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
} finally {
  closeDb()
}
