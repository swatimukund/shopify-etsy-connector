/**
 * write-test.ts — prove the live write path without moving any stock.
 *
 *   npm run write:test -- B-001                  # real Shopify write, no-op value
 *   npm run write:test -- B-001 --channel etsy   # Etsy: verify the PUT body only
 *   npm run write:test -- B-001 --channel etsy --send   # ...and actually send it
 *
 * WHY A NO-OP WRITE
 *
 * Until a real sale arrives, the writers have never executed — every attempt
 * was stopped by a gate. So the first genuine write would happen unattended,
 * mid-sale, on a one-of-a-kind saree. If a scope, an id format or a mutation
 * shape is wrong, that is a bad moment to find out.
 *
 * This performs a REAL write of the quantity the SKU ALREADY HAS. The API call,
 * the credentials and the response are genuine; the number does not move.
 *
 * WHY ETSY IS TREATED DIFFERENTLY
 *
 * Shopify has an endpoint meaning "set this number", so a no-op is genuinely
 * inert. Etsy replaces the listing's entire inventory object, so a bug in
 * rebuilding it could erase variants, prices or property values from a live
 * listing — a no-op quantity is no protection at all.
 *
 * So for Etsy this GETs the current object, rebuilds exactly what would be
 * sent, and COMPARES the two field by field. That proves the dangerous part
 * without risking anything. Sending is opt-in.
 */

import { config, isWriteAllowed, requireCredentials } from '../config.js'
import { writeShopifyInventory } from '../channels/shopify-writer.js'
import { buildInventoryUpdate, writeEtsyInventory } from '../channels/etsy-writer.js'
import { etsyRequest } from '../channels/etsy.js'
import { fetchShopifyCatalogue } from '../channels/shopify.js'
import { findMappingBySku } from '../services/store.js'
import { getDb, closeDb } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'

function currentMaster(sku: string): number | null {
  const row = getDb().prepare(`SELECT quantity FROM stock WHERE sku = ?`).get(sku) as
    | { quantity: number }
    | undefined
  return row?.quantity ?? null
}

/** Compare the rebuilt Etsy body against what Etsy currently holds. */
function verifyEtsyRebuild(current: any, rebuilt: any, productId: number, quantity: number): boolean {
  let ok = true
  const say = (pass: boolean, message: string) => {
    console.log(`    ${pass ? '✓' : '✗'} ${message}`)
    if (!pass) ok = false
  }

  const live = (current.products ?? []).filter((p: any) => !p.is_deleted)
  const out = rebuilt.products ?? []

  say(live.length === out.length, `variant count preserved (${live.length})`)

  for (const [i, before] of live.entries()) {
    const after = out[i]
    if (!after) { say(false, `variant ${i} missing from rebuilt body`); continue }

    say(after.sku === (before.sku ?? ''), `variant ${i} sku preserved (${after.sku || 'empty'})`)
    say(
      (after.property_values ?? []).length === (before.property_values ?? []).length,
      `variant ${i} property_values preserved (${(after.property_values ?? []).length})`,
    )
    say(
      (after.offerings ?? []).length === (before.offerings ?? []).length,
      `variant ${i} offering count preserved`,
    )

    for (const [j, offBefore] of (before.offerings ?? []).entries()) {
      const offAfter = (after.offerings ?? [])[j]
      if (!offAfter) { say(false, `offering ${j} missing`); continue }

      // Price legitimately changes REPRESENTATION — {amount, divisor} becomes a
      // float — but must be numerically identical.
      const priceBefore =
        typeof offBefore.price === 'number'
          ? offBefore.price
          : offBefore.price.amount / offBefore.price.divisor
      say(
        Math.abs(priceBefore - offAfter.price) < 0.0001,
        `offering ${j} price unchanged (${priceBefore} → ${offAfter.price})`,
      )
      say(offAfter.is_enabled === offBefore.is_enabled, `offering ${j} is_enabled preserved`)
      say(
        offAfter.readiness_state_id === offBefore.readiness_state_id,
        `offering ${j} readiness_state_id preserved (${offAfter.readiness_state_id})`,
      )

      const isTarget = before.product_id === productId
      const expected = isTarget ? quantity : offBefore.quantity
      say(
        offAfter.quantity === expected,
        `offering ${j} quantity ${isTarget ? 'set to target' : 'untouched'} (${offAfter.quantity})`,
      )
    }
  }

  say(
    JSON.stringify(rebuilt.price_on_property) === JSON.stringify(current.price_on_property ?? []),
    'price_on_property preserved',
  )
  say(
    JSON.stringify(rebuilt.readiness_state_on_property) ===
      JSON.stringify(current.readiness_state_on_property ?? []),
    'readiness_state_on_property preserved',
  )
  return ok
}

async function main(): Promise<void> {
  const sku = process.argv[2]
  const channel = process.argv.includes('--channel')
    ? process.argv[process.argv.indexOf('--channel') + 1]
    : 'shopify'
  const send = process.argv.includes('--send')

  if (!sku || sku.startsWith('--')) {
    throw new Error('Give a SKU:  npm run write:test -- B-001')
  }

  requireCredentials('SHOPIFY_STORE', 'SHOPIFY_TOKEN')
  runMigrations()

  const mapping = findMappingBySku(sku)
  if (!mapping) throw new Error(`${sku} is not in sku_map. Run map:skus first.`)

  const quantity = currentMaster(sku)
  if (quantity === null) throw new Error(`${sku} has no stock row. Run seed:stock first.`)

  const gate = isWriteAllowed(sku)

  console.log('')
  console.log(`  SKU            : ${sku}`)
  console.log(`  master says    : ${quantity}`)
  console.log(`  channel        : ${channel}`)
  console.log(`  mode           : ${config.syncEnabled ? 'LIVE' : 'shadow'}`)
  console.log(`  write allowed  : ${gate.allowed ? 'yes' : 'no — ' + gate.reason}`)
  console.log('')
  console.log(`  This writes the quantity the SKU ALREADY HAS (${quantity}), so nothing moves.`)
  console.log('')

  if (channel === 'etsy') {
    // ---- Etsy: verify the rebuild before trusting it with a live listing ----
    const listingId = mapping.etsy_listing_id
    const productId = Number(mapping.etsy_product_id)

    console.log(`  Reading listing ${listingId}…`)
    const current = await etsyRequest<any>(
      `/listings/${listingId}/inventory`,
      'etsy get inventory',
    )
    const { body, changed } = buildInventoryUpdate(current, productId, quantity)

    console.log('')
    console.log('  Comparing the body we WOULD send against what Etsy holds:')
    const ok = verifyEtsyRebuild(current, body, productId, quantity)
    console.log('')

    if (!changed) {
      console.log('  ⚠ product_id not found in the listing — re-run map:skus.')
      return
    }
    if (!ok) {
      console.log('  ✗ REBUILD IS NOT FAITHFUL. Do not send this. Nothing was sent.')
      process.exitCode = 1
      return
    }

    console.log('  ✓ The rebuilt object matches the live one, except the target quantity.')

    if (!send) {
      console.log('    Nothing sent. Re-run with --send to perform the real PUT.')
      console.log('')
      return
    }

    console.log('  Sending the PUT…')
    const result = await writeEtsyInventory(sku, quantity)
    console.log(`  → ${result.ok ? 'OK' : result.skipped ? 'SKIPPED' : 'FAILED'}: ${result.detail}`)
    console.log('')
    return
  }

  // ---- Shopify: a genuine no-op write ------------------------------------
  const before = (await fetchShopifyCatalogue()).variants.find((v) => v.sku === sku)
  console.log(`  Shopify currently has : ${before?.quantity ?? 'unknown'}`)
  console.log('  Writing…')

  const result = await writeShopifyInventory(sku, quantity)
  console.log(`  → ${result.ok ? 'OK' : result.skipped ? 'SKIPPED' : 'FAILED'}: ${result.detail}`)

  if (result.ok) {
    const after = (await fetchShopifyCatalogue()).variants.find((v) => v.sku === sku)
    console.log(`  Shopify now has       : ${after?.quantity ?? 'unknown'}`)
    console.log('')

    // BE HONEST ABOUT WHAT WAS ACTUALLY EXERCISED.
    //
    // The writer short-circuits when the value already matches, which saves a
    // call and keeps the shop's inventory history clean — but it means the
    // MUTATION never ran. Reporting that as "the write path works" would claim
    // more than was tested, and this script exists precisely to stop untested
    // paths reaching a real sale.
    if (result.detail.includes('already')) {
      console.log('  ~ Read path, credentials, ids and gates all verified.')
      console.log('    The MUTATION was not exercised — the quantity already matched,')
      console.log('    so the writer short-circuited before calling it.')
      console.log('    To exercise the mutation, use a SKU whose Shopify quantity')
      console.log('    differs from the master, on an item that is not purchasable.')
    } else if (after?.quantity === quantity) {
      console.log('  ✓ MUTATION EXECUTED and Shopify now holds the intended value.')
    } else {
      console.log('  ⚠ Write reported success but Shopify does not show the value — investigate.')
    }
  }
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
