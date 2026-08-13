-- schema.sql — the shape of the whole system.
--
-- Every statement is "IF NOT EXISTS", which makes running this file safe any
-- number of times. That property is what lets migrate.ts run on every boot.

-- ---------------------------------------------------------------------------
-- sku_map — the join key between the two worlds.
--
-- Shopify and Etsy have no idea the other exists. The only thing linking a
-- Shopify product to an Etsy listing is the SKU *you* typed into both. This
-- table records that link plus the opaque ids each API actually needs.
--
-- Shopify needs TWO ids to set inventory: the inventory_item_id (which
-- variant) and the location_id (which warehouse). Etsy also needs two: the
-- listing_id (the page) and the product_id (the variant within it).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sku_map (
  sku                        TEXT PRIMARY KEY,
  shopify_inventory_item_id  TEXT,
  shopify_location_id        TEXT,
  etsy_listing_id            TEXT,
  etsy_product_id            TEXT,
  -- Set to 0 to retire a SKU without deleting its history.
  active                     INTEGER NOT NULL DEFAULT 1,
  created_at                 TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                 TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Reverse lookups: a webhook gives you a channel id and you need the SKU.
CREATE INDEX IF NOT EXISTS idx_sku_map_shopify_item
  ON sku_map (shopify_inventory_item_id);
CREATE INDEX IF NOT EXISTS idx_sku_map_etsy_listing
  ON sku_map (etsy_listing_id);


-- ---------------------------------------------------------------------------
-- stock — YOUR SOURCE OF TRUTH.
--
-- Not Shopify's number. Not Etsy's number. This one. Both channels are
-- downstream copies that get told what this table says.
--
-- The CHECK constraint is a real safety net: if a bug ever tries to write a
-- negative quantity, SQLite rejects the write instead of storing nonsense.
-- Two near-simultaneous sales of a quantity-1 saree is exactly the case that
-- would otherwise land you at -1.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock (
  sku         TEXT PRIMARY KEY,
  quantity    INTEGER NOT NULL CHECK (quantity >= 0),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------------
-- events — idempotency memory. "Have I already handled this?"
--
-- Both Shopify and Etsy retry webhooks when they don't get a fast 200. That
-- means the SAME order will arrive twice, and a naive connector decrements
-- stock twice for one sale.
--
-- The fix is this table's PRIMARY KEY. event_id is channel + order id, e.g.
-- 'shopify:5678901234'. Insert it before processing; if the insert fails on a
-- uniqueness violation, you've seen it, so skip. The database enforces
-- "exactly once" — not your if-statement.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events (
  event_id      TEXT PRIMARY KEY,
  channel       TEXT NOT NULL CHECK (channel IN ('shopify', 'etsy')),
  -- The raw webhook body, stored verbatim as JSON text. When something looks
  -- wrong three weeks from now, this is the evidence of what actually arrived.
  payload       TEXT,
  received_at   TEXT NOT NULL DEFAULT (datetime('now')),
  -- NULL until processing finishes. A row with received_at but no
  -- processed_at means the connector died mid-event — worth investigating.
  processed_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_received ON events (received_at);


-- ---------------------------------------------------------------------------
-- sync_log — the audit trail, and the reason this is a learning project
-- rather than a black box.
--
-- Every decision lands here, including the ones that wrote nothing. In shadow
-- mode this fills with result='shadow' rows. You read them against what you
-- did by hand that day; when they agree every time, the logic is correct and
-- you've earned the right to flip SYNC_ENABLED.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_log (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  sku                TEXT,
  channel            TEXT,
  -- The ABSOLUTE quantity we intended the channel to end up at — never a
  -- delta. "Set SKU-1042 to 1", never "decrement by 1". Re-running an
  -- absolute write is harmless; re-running a delta corrupts your stock.
  intended_quantity  INTEGER,
  result             TEXT NOT NULL CHECK (result IN ('ok', 'error', 'shadow', 'skipped')),
  -- Free text: the API response, the error message, why it was skipped.
  detail             TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_log_created ON sync_log (created_at);
CREATE INDEX IF NOT EXISTS idx_sync_log_sku ON sync_log (sku, created_at);


-- ---------------------------------------------------------------------------
-- jobs — the durable serial queue. (Phase 3 uses this; created now so the
-- schema is complete and you never migrate mid-project.)
--
-- Outward pushes queue here and a single worker drains them ONE AT A TIME.
-- Concurrency of exactly 1 is the race-condition fix: two simultaneous sales
-- cannot interleave. Keeping the queue in SQLite rather than in memory means
-- pending work survives a crash or a laptop reboot.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  sku              TEXT NOT NULL,
  -- The channel to write TO (never the one the sale came from — writing back
  -- to the source channel risks a feedback loop).
  channel          TEXT NOT NULL CHECK (channel IN ('shopify', 'etsy')),
  target_quantity  INTEGER NOT NULL CHECK (target_quantity >= 0),
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  -- Exponential backoff: 1s, 2s, 4s, 8s… so a struggling API isn't hammered.
  next_attempt_at  TEXT,
  last_error       TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The worker's one hot query: "what's the oldest job that's due?"
CREATE INDEX IF NOT EXISTS idx_jobs_claimable
  ON jobs (status, next_attempt_at);


-- ---------------------------------------------------------------------------
-- dead_letter — where a job goes after it has exhausted its retries.
--
-- Nothing is ever silently dropped. A row here means "Etsy has been out of
-- sync since 3:04pm" and it surfaces on /status, so you find out before a
-- customer does.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dead_letter (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id           INTEGER,
  sku              TEXT,
  channel          TEXT,
  target_quantity  INTEGER,
  last_error       TEXT,
  -- Set once you've dealt with it by hand, so /status stops shouting.
  resolved_at      TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
