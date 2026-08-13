/**
 * db/inspect.ts — read-only window into the database.
 *
 * Run it:   npm run db:inspect
 *
 * Right now every table is empty, so this looks pointless. It isn't: from
 * Phase 3 onward, shadow mode's entire value depends on you being able to read
 * sync_log and ask "is that what I would have done by hand?". A one-command
 * answer to that question is the difference between actually checking and
 * telling yourself you'll check later.
 *
 * It only ever SELECTs. Nothing here writes, so it is always safe to run —
 * including while the server is up, thanks to WAL mode allowing concurrent
 * readers.
 */

import { fileURLToPath } from 'node:url'
import { getDb, closeDb } from './index.js'
import { config } from '../config.js'
import { renderTable } from '../lib/table.js'

/** Which tables migrate.ts has actually created so far. Asking sqlite_master
 *  rather than assuming means this script gives a useful message on a fresh
 *  clone instead of throwing "no such table". */
function existingTables(): string[] {
  return (
    getDb()
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

/**
 * Print the newest rows of a table, or a one-line note when it's empty.
 *
 * Ordered newest-first because that's the question you'll actually be asking:
 * "what just happened?", not "what happened first, months ago".
 */
function showRecent(table: string, orderBy: string, limit = 10): void {
  const rows = getDb()
    .prepare(`SELECT * FROM ${table} ORDER BY ${orderBy} DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>

  console.log(`\n  ${table} — most recent ${rows.length || 0}`)
  console.log(renderTable(rows))
}

export function inspect(): void {
  const db = getDb()
  const tables = existingTables()

  console.log('')
  console.log(`  Database: ${config.db.path}`)
  console.log(`  Mode:     ${config.syncEnabled ? 'LIVE — writes enabled' : 'shadow — no writes'}`)

  if (tables.length === 0) {
    console.log('\n  No tables yet. Run `npm run db:migrate` first.\n')
    return
  }

  // ---------------------------------------------------------------------------
  // Row counts — the 10-second overview.
  // ---------------------------------------------------------------------------
  // Interpolating `table` into SQL is safe here *only* because these names come
  // from sqlite_master, not from user input. Anywhere a value could come from a
  // webhook or a CLI argument, it must be a bound ? parameter instead.
  const counts = tables.map((table) => ({
    table,
    rows: (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  }))

  console.log('\n  Row counts')
  console.log(renderTable(counts))

  // ---------------------------------------------------------------------------
  // The tables worth eyeballing, in the order you'd actually want them.
  //
  // sync_log first: it's the audit trail, and from Phase 3 it's the thing you
  // compare against your own manual work each evening.
  // ---------------------------------------------------------------------------
  const recent: Array<[table: string, orderBy: string]> = [
    ['sync_log', 'created_at'],
    ['jobs', 'created_at'],
    ['dead_letter', 'created_at'],
    ['events', 'received_at'],
    ['stock', 'updated_at'],
    ['sku_map', 'updated_at'],
  ]

  for (const [table, orderBy] of recent) {
    if (tables.includes(table)) showRecent(table, orderBy)
  }

  // ---------------------------------------------------------------------------
  // The one cross-table check that's cheap and catches a real Phase 2 problem:
  // a SKU with stock but no channel mapping can never be pushed anywhere. It
  // would fail silently, which is the worst way for it to fail.
  // ---------------------------------------------------------------------------
  if (tables.includes('stock') && tables.includes('sku_map')) {
    const orphans = db
      .prepare(
        `SELECT s.sku, s.quantity
           FROM stock s
           LEFT JOIN sku_map m ON m.sku = s.sku
          WHERE m.sku IS NULL
          ORDER BY s.sku`,
      )
      .all() as Array<Record<string, unknown>>

    if (orphans.length > 0) {
      console.log(`\n  ⚠ ${orphans.length} SKU(s) in stock with no sku_map entry`)
      console.log(renderTable(orphans))
    }
  }

  console.log('')
}

// Only runs when this file is launched directly, not when it's imported.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  inspect()
  // Close explicitly so the WAL is checkpointed back into the .db file. A
  // short-lived script that just exits can leave a -wal sidecar behind.
  closeDb()
}
