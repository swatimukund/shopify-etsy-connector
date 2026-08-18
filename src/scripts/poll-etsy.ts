/**
 * poll-etsy.ts — run one Etsy poll by hand.
 *
 *   npm run poll:etsy
 *
 * The server polls automatically every minute. This is for when you want to
 * check it right now — after a sale, or while confirming the token works.
 *
 * Safe to run repeatedly: anything already in the events table is skipped.
 */

import { requireCredentials } from '../config.js'
import { closeDb } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'
import { pollEtsyOnce } from '../services/etsy-poller.js'

async function main(): Promise<void> {
  requireCredentials('ETSY_API_KEY')
  runMigrations()

  console.log('')
  console.log('  Polling Etsy for recent orders…')
  console.log('')

  const outcome = await pollEtsyOnce((message) => console.log(`  ${message}`))

  console.log('')
  console.log(`  receipts seen : ${outcome.receiptsSeen}`)
  console.log(`  new receipts  : ${outcome.newReceipts}`)
  console.log(`  lines applied : ${outcome.linesApplied}`)
  console.log(`  skipped       : ${outcome.skipped}`)
  for (const error of outcome.errors) console.log(`  ERROR: ${error}`)

  if (outcome.baseline) {
    console.log('')
    console.log('  FIRST RUN — those receipts were recorded as a baseline and NOT applied.')
    console.log('  Replaying historical orders would decrement stock for sales already')
    console.log('  reflected in the quantities you seeded from. Only later orders count.')
  } else if (outcome.newReceipts === 0) {
    console.log('')
    console.log('  Nothing new — every recent receipt has already been recorded.')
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
