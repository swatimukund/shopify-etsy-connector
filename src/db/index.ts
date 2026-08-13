/**
 * db/index.ts — opens the SQLite connection and configures it correctly.
 *
 * better-sqlite3 is SYNCHRONOUS: `db.prepare(...).get()` returns a row, no
 * await. That feels wrong in Node until you realise SQLite is a local file
 * read, measured in microseconds, not a network call. Synchronous also makes
 * transactions genuinely atomic without any async interleaving to reason
 * about — which is exactly what you want when guarding unique inventory.
 */

import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { config } from '../config.js'

let instance: DatabaseType | null = null

/**
 * Returns the shared connection, opening it on first call.
 *
 * One connection for the whole process, on purpose. SQLite allows many
 * readers but only one writer, and a single connection sidesteps the whole
 * class of "database is locked" problems.
 */
export function getDb(): DatabaseType {
  if (instance) return instance

  // ./data/ won't exist on a fresh clone; SQLite won't create the directory.
  mkdirSync(dirname(config.db.path), { recursive: true })

  const db = new Database(config.db.path)

  // -------------------------------------------------------------------------
  // PRAGMAs — connection settings. These three matter.
  // -------------------------------------------------------------------------

  // WAL (write-ahead logging): readers no longer block the writer, and you can
  // safely COPY THE FILE WHILE THE SERVER IS RUNNING. That second property is
  // your backup story — without WAL, a copy taken mid-write can be corrupt.
  db.pragma('journal_mode = WAL')

  // If another process holds the write lock, wait up to 5s instead of
  // instantly throwing SQLITE_BUSY.
  db.pragma('busy_timeout = 5000')

  // SQLite ignores foreign keys unless you ask. Off by default for backwards
  // compatibility; there is no good reason to leave it off.
  db.pragma('foreign_keys = ON')

  // NORMAL is the right pairing with WAL: durable across app crashes, and only
  // at risk in an OS-level crash or power cut. FULL fsyncs on every commit and
  // is meaningfully slower for no benefit you need here.
  db.pragma('synchronous = NORMAL')

  instance = db
  return db
}

/**
 * Close cleanly on shutdown. This checkpoints the WAL back into the main .db
 * file, so you don't leave a stale -wal sidecar behind.
 */
export function closeDb(): void {
  if (instance) {
    instance.close()
    instance = null
  }
}

/** Cheap liveness probe for /health: can we actually read from the file? */
export function pingDb(): boolean {
  try {
    getDb().prepare('SELECT 1 AS ok').get()
    return true
  } catch {
    return false
  }
}
