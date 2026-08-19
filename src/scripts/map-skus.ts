/**
 * map-skus.ts — Phase 2. Join the two catalogues on SKU and fill sku_map.
 *
 *   npm run map:skus              → report, and write the safe pairs
 *   npm run map:skus -- --dry-run → report only, write nothing
 *
 * THE RULE THIS SCRIPT OBEYS
 *
 * It never guesses. No fuzzy matching, no "these titles look similar", no
 * case-insensitive fallback. A SKU either matches exactly on both sides or it
 * is reported as a problem for you to fix by hand.
 *
 * That is not laziness. Your sarees are one-of-a-kind, quantity-1 pieces, so a
 * wrong mapping does not cause a small error — it decrements the wrong item
 * and leaves a sold piece listed for sale. A missing mapping is visible and
 * annoying; a wrong mapping is invisible and expensive.
 *
 * WHAT GETS WRITTEN
 *
 * Only unambiguous pairs: exactly one Shopify variant and exactly one Etsy
 * variant carrying that SKU. Everything else is reported and skipped.
 *
 * This touches your local SQLite only. No channel is written to.
 */

import { config, requireCredentials } from '../config.js'
import { fetchShopifyCatalogue, type ShopifyVariant } from '../channels/shopify.js'
import { fetchEtsyCatalogue, type EtsyVariant } from '../channels/etsy.js'
import { getDb, closeDb } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'
import { renderTable } from '../lib/table.js'

/** Group variants by SKU, ignoring the ones with no SKU at all. */
function indexBySku<T extends { sku: string }>(variants: T[]): Map<string, T[]> {
  const index = new Map<string, T[]>()
  for (const variant of variants) {
    if (!variant.sku) continue
    const existing = index.get(variant.sku)
    if (existing) existing.push(variant)
    else index.set(variant.sku, [variant])
  }
  return index
}

interface MatchedPair {
  sku: string
  shopify: ShopifyVariant
  etsy: EtsyVariant
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run')

  requireCredentials('SHOPIFY_STORE', 'SHOPIFY_TOKEN', 'ETSY_API_KEY', 'ETSY_TOKEN')

  console.log('')
  console.log('  Phase 2 — SKU mapping')
  console.log(dryRun ? '  DRY RUN — nothing will be written.' : '  Writes to sku_map (local SQLite only).')
  console.log('')

  const shopify = await fetchShopifyCatalogue((m) => process.stdout.write(`\r  shopify… ${m}`))
  process.stdout.write('\r'.padEnd(60) + '\r')
  console.log(`  Shopify: ${shopify.variants.length} variants`)

  const etsy = await fetchEtsyCatalogue((m) => process.stdout.write(`\r  etsy… ${m}`))
  process.stdout.write('\r'.padEnd(60) + '\r')
  console.log(`  Etsy:    ${etsy.variants.length} variants across ${etsy.listingCount} listings`)

  const shopifyBySku = indexBySku(shopify.variants)
  const etsyBySku = indexBySku(etsy.variants)

  // ---------------------------------------------------------------------------
  // Classify every SKU seen on either side.
  // ---------------------------------------------------------------------------
  const matched: MatchedPair[] = []
  const ambiguous: Array<{ sku: string; shopify_variants: number; etsy_variants: number }> = []
  const shopifyOnly: string[] = []
  const etsyOnly: string[] = []

  for (const [sku, shopifyVariants] of shopifyBySku) {
    const etsyVariants = etsyBySku.get(sku)

    if (!etsyVariants) {
      shopifyOnly.push(sku)
      continue
    }

    // Present on both, but only safe to map when each side has exactly one
    // claimant. Two Shopify variants sharing a SKU means a sale cannot be
    // attributed, so it is skipped rather than guessed at.
    const first = shopifyVariants[0]
    const etsyFirst = etsyVariants[0]
    if (shopifyVariants.length === 1 && etsyVariants.length === 1 && first && etsyFirst) {
      matched.push({ sku, shopify: first, etsy: etsyFirst })
    } else {
      ambiguous.push({
        sku,
        shopify_variants: shopifyVariants.length,
        etsy_variants: etsyVariants.length,
      })
    }
  }

  for (const sku of etsyBySku.keys()) {
    if (!shopifyBySku.has(sku)) etsyOnly.push(sku)
  }

  const shopifyNoSku = shopify.variants.filter((v) => !v.sku).length
  const etsyNoSku = etsy.variants.filter((v) => !v.sku).length

  // ---------------------------------------------------------------------------
  // Report
  // ---------------------------------------------------------------------------
  console.log('')
  console.log('  ── Summary ' + '─'.repeat(48))
  console.log(
    renderTable([
      { outcome: 'matched (mappable)', skus: matched.length },
      { outcome: 'ambiguous — skipped', skus: ambiguous.length },
      { outcome: 'Shopify only', skus: shopifyOnly.length },
      { outcome: 'Etsy only', skus: etsyOnly.length },
      { outcome: 'Shopify variants w/o SKU', skus: shopifyNoSku },
      { outcome: 'Etsy variants w/o SKU', skus: etsyNoSku },
    ]),
  )

  if (matched.length > 0) {
    console.log('')
    console.log(`  ✓ ${matched.length} SKU(s) matched on both channels:`)
    console.log(
      renderTable(
        matched.map((m) => ({
          sku: m.sku,
          shopify_qty: m.shopify.quantity,
          etsy_qty: m.etsy.quantity,
          // A preview of the Phase 6 reconciliation sweep: where the two
          // channels already disagree, before the connector touches anything.
          drift: m.shopify.quantity === m.etsy.quantity ? '' : '⚠ differs',
          etsy_listing: m.etsy.listingId,
        })),
      ),
    )

    const drifted = matched.filter((m) => m.shopify.quantity !== m.etsy.quantity)
    if (drifted.length > 0) {
      console.log('')
      console.log(`  ⚠ ${drifted.length} matched SKU(s) already disagree between channels.`)
      console.log('    Not an error — it is what the reconciliation sweep exists to catch.')
      console.log('    Decide which number is right before enabling writes.')
    }
  }

  if (ambiguous.length > 0) {
    console.log('')
    console.log(`  ⚠ ${ambiguous.length} SKU(s) exist on both sides but are AMBIGUOUS — not mapped:`)
    console.log(renderTable(ambiguous))
    console.log('    Give each variant its own SKU, then re-run. These are the')
    console.log('    dangerous ones: a sale could be attributed to the wrong item.')
  }

  if (etsyOnly.length > 0) {
    console.log('')
    console.log(`  ⚠ ${etsyOnly.length} SKU(s) on Etsy with no Shopify match:`)
    console.log(renderTable(etsyOnly.map((sku) => ({ sku }))))
    console.log('    Either the SKU is mistyped on one side, or the item is Etsy-only.')
  }

  if (shopifyOnly.length > 0) {
    console.log('')
    console.log(`  ${shopifyOnly.length} SKU(s) on Shopify with no Etsy match.`)
    console.log('    Usually fine — most products are not cross-listed. Not shown in full.')
  }

  // ---------------------------------------------------------------------------
  // Write
  // ---------------------------------------------------------------------------
  if (dryRun) {
    console.log('')
    console.log('  Dry run — sku_map was not written.')
    console.log('')
    return
  }

  runMigrations()
  const db = getDb()

  if (!config.shopify.locationId) {
    console.log('')
    console.log('  Note: SHOPIFY_LOCATION_ID is not set, so shopify_location_id will be')
    console.log('  left empty. Phase 4 needs it to write inventory. Get it from')
    console.log('  Settings > Locations > click the location — the number in the URL.')
  }

  // One transaction: either the whole mapping lands or none of it does. A
  // half-written sku_map would be worse than an unwritten one.
  const upsert = db.prepare(`
    INSERT INTO sku_map (
      sku, shopify_inventory_item_id, shopify_location_id,
      etsy_listing_id, etsy_product_id, active, updated_at
    )
    VALUES (?, ?, ?, ?, ?, 1, datetime('now'))
    ON CONFLICT(sku) DO UPDATE SET
      shopify_inventory_item_id = excluded.shopify_inventory_item_id,
      shopify_location_id       = excluded.shopify_location_id,
      etsy_listing_id           = excluded.etsy_listing_id,
      etsy_product_id           = excluded.etsy_product_id,
      active                    = 1,
      updated_at                = datetime('now')
  `)

  const writeAll = db.transaction((pairs: MatchedPair[]) => {
    for (const pair of pairs) {
      upsert.run(
        pair.sku,
        pair.shopify.inventoryItemId,
        config.shopify.locationId || null,
        String(pair.etsy.listingId),
        String(pair.etsy.productId),
      )
    }
  })

  writeAll(matched)

  // ---------------------------------------------------------------------------
  // Retire mappings whose SKU is no longer matched on both channels.
  //
  // A listing that is deactivated, sold out or deleted leaves its sku_map row
  // behind. Left active, a later sale on the OTHER channel would queue a write
  // to something that no longer exists — a failed job and a dead_letter row in
  // live mode, and a misleading log line even in shadow.
  //
  // active = 0 rather than DELETE, which is exactly what that column is for:
  // the SKU stops being acted on but its history survives, and re-listing the
  // item revives the row on the next run instead of losing the ids.
  // ---------------------------------------------------------------------------
  const matchedSkus = new Set(matched.map((pair) => pair.sku))

  const stale = (
    db.prepare(`SELECT sku FROM sku_map WHERE active = 1`).all() as Array<{ sku: string }>
  )
    .map((row) => row.sku)
    .filter((sku) => !matchedSkus.has(sku))

  if (stale.length > 0) {
    const retire = db.prepare(
      `UPDATE sku_map SET active = 0, updated_at = datetime('now') WHERE sku = ?`,
    )
    const retireAll = db.transaction((skus: string[]) => {
      for (const sku of skus) retire.run(sku)
    })
    retireAll(stale)

    console.log('')
    console.log(`  Retired ${stale.length} mapping(s) no longer matched on both channels:`)
    console.log(renderTable(stale.map((sku) => ({ sku, action: 'active → 0' }))))
    console.log('    History kept. Re-listing the item revives the row on the next run.')
  }

  const total = (
    db.prepare('SELECT COUNT(*) AS n FROM sku_map WHERE active = 1').get() as { n: number }
  ).n

  console.log('')
  console.log('')
  console.log(`  Wrote ${matched.length} mapping(s). sku_map now holds ${total} active row(s).`)
  console.log('  Inspect anytime with: npm run db:inspect')
  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
} finally {
  // Always close, so the write-ahead log is checkpointed back into the .db
  // file even when the run failed partway.
  closeDb()
}
