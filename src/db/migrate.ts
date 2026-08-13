/**
 * db/migrate.ts — applies schema.sql to the database.
 *
 * Run it directly:   npm run db:migrate
 * It also runs automatically on server boot (see src/index.ts).
 *
 * Running it repeatedly is safe because every statement in schema.sql is
 * "IF NOT EXISTS". That is the whole migration strategy for now, and it is
 * enough while the schema only ever grows. The day you need to CHANGE an
 * existing column, you'll want numbered migration files instead — SQLite's
 * ALTER TABLE is limited, so that day involves creating a new table and
 * copying rows. Not today.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getDb } from './index.js'

// Resolve schema.sql relative to THIS file rather than the working directory,
// so migrate works no matter where you invoke npm from.
const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url))

export function runMigrations(): string[] {
  const db = getDb()
  const sql = readFileSync(SCHEMA_PATH, 'utf8')

  // .exec() runs a whole script of semicolon-separated statements. It wraps
  // them in an implicit transaction, so a syntax error partway through rolls
  // the entire file back — you never end up half-migrated.
  db.exec(sql)

  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name`,
    )
    .all() as Array<{ name: string }>

  return tables.map((t) => t.name)
}

// The ESM equivalent of Python's `if __name__ == "__main__"`. True only when
// this file was launched directly, not when another module imported it.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tables = runMigrations()
  console.log(`Migrated. Tables now present (${tables.length}):`)
  for (const name of tables) console.log(`  - ${name}`)
}
