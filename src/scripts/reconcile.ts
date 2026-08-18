/**
 * reconcile.ts — run one reconciliation sweep by hand.
 *
 *   npm run reconcile
 *
 * Reads both channels, compares them to the master, and reports every
 * disagreement. Reports only — correcting drift is a policy decision
 * (master-wins vs latest-edit-wins) worth making deliberately after you have
 * watched the mismatches for a while.
 */

import { requireCredentials } from '../config.js'
import { closeDb } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'
import { reconcileOnce } from '../services/reconcile.js'
import { renderTable } from '../lib/table.js'

async function main(): Promise<void> {
  requireCredentials('SHOPIFY_STORE', 'SHOPIFY_TOKEN', 'ETSY_API_KEY')
  runMigrations()

  console.log('')
  console.log('  Reconciliation sweep — reading both channels…')
  console.log('')

  const result = await reconcileOnce((message) => console.log(`  ${message}`))

  console.log(`  ${result.checked} mapped SKU(s) checked`)

  if (result.drift.length === 0) {
    console.log('  No drift. Both channels agree with the master.')
  } else {
    console.log('')
    console.log(`  ⚠ ${result.drift.length} mismatch(es):`)
    console.log(
      renderTable(
        result.drift.map((d) => ({
          sku: d.sku,
          channel: d.channel,
          master: d.master,
          channel_says: d.channelQuantity,
        })),
      ),
    )
    console.log('')
    console.log('  Each is also recorded in sync_log with result=error.')
  }

  for (const error of result.errors) console.log(`  ERROR: ${error}`)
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
