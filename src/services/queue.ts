/**
 * services/queue.ts — the durable serial queue and its single worker.
 *
 * WHY A QUEUE AT ALL
 *
 * Two sales arriving seconds apart must not interleave. A single worker
 * draining one job at a time makes that impossible by construction — far
 * easier to reason about than locks, and at your volume it is not a
 * compromise but the correct design.
 *
 * WHY IT LIVES IN SQLITE
 *
 * An in-memory queue loses everything on a crash or a laptop reboot. Since a
 * pending job here means "Etsy still thinks that saree is available", losing
 * one is exactly the failure this project exists to prevent. Rows in a table
 * survive restarts.
 *
 * WHAT A JOB CARRIES
 *
 * An ABSOLUTE target quantity — "set SKU-1042 to 1" — never a delta. That is
 * what makes a retry safe: running the same job twice lands on the same
 * answer. A delta job double-applied silently corrupts your stock, and after
 * a network timeout you often cannot tell whether the first attempt landed.
 */

import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { logSync, type Channel } from './store.js'
import { writeShopifyInventory } from '../channels/shopify-writer.js'
import { writeEtsyInventory } from '../channels/etsy-writer.js'

/** Attempts before a job is given up on and moved to dead_letter. */
const MAX_ATTEMPTS = 5

/** How often the worker looks for due work when the queue is empty. */
const IDLE_POLL_MS = 2000

export interface Job {
  id: number
  sku: string
  channel: Channel
  target_quantity: number
  attempts: number
}

/**
 * Set by a running worker so enqueue() can wake it immediately.
 *
 * Without this the worker only notices new work on its next idle poll, so a
 * job could sit for up to IDLE_POLL_MS doing nothing while the whole point of
 * this project is shrinking the window in which two channels disagree.
 *
 * Null when no worker is running — the scripts and tests enqueue perfectly
 * well without one, and the rows simply wait in SQLite until a worker starts.
 */
let wakeWorker: (() => void) | null = null

/**
 * Add a job.
 *
 * Note there is no deduplication here, on purpose. If two sales of the same
 * SKU arrive, both enqueue — and because each carries an absolute quantity,
 * the later one simply overwrites the earlier one's effect. Collapsing them
 * would be an optimisation with a correctness risk attached.
 */
export function enqueue(sku: string, channel: Channel, targetQuantity: number): number {
  const info = getDb()
    .prepare(
      `INSERT INTO jobs (sku, channel, target_quantity, status, next_attempt_at)
       VALUES (?, ?, ?, 'pending', datetime('now'))`,
    )
    .run(sku, channel, targetQuantity)

  // Nudge the worker rather than letting it discover this on its next poll.
  wakeWorker?.()

  return Number(info.lastInsertRowid)
}

/**
 * Claim the oldest job that is due, marking it 'running' in the same step.
 *
 * Claim and mark must be one atomic statement. With two of them there is a
 * window where a second worker could claim the same row — and while this
 * project runs exactly one worker today, writing it correctly costs nothing
 * and removes a trap for whoever adds a second later.
 */
export function claimNextJob(): Job | null {
  const db = getDb()

  const claim = db.transaction((): Job | null => {
    const job = db
      .prepare(
        `SELECT id, sku, channel, target_quantity, attempts
           FROM jobs
          WHERE status = 'pending'
            AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
          ORDER BY id
          LIMIT 1`,
      )
      .get() as Job | undefined

    if (!job) return null

    db.prepare(
      `UPDATE jobs
          SET status = 'running', attempts = attempts + 1, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(job.id)

    return job
  })

  return claim()
}

function completeJob(id: number): void {
  getDb()
    .prepare(`UPDATE jobs SET status = 'done', updated_at = datetime('now') WHERE id = ?`)
    .run(id)
}

/**
 * Record a failure: either schedule a retry, or give up and dead-letter it.
 *
 * Backoff doubles — 1s, 2s, 4s, 8s, 16s — so a struggling API is not hammered
 * while it recovers. SQLite has no interval arithmetic helper, so the delay is
 * expressed as a datetime modifier string.
 */
function failJob(job: Job, error: string): void {
  const db = getDb()

  if (job.attempts >= MAX_ATTEMPTS) {
    // Nothing is ever silently dropped. A dead_letter row means a channel is
    // out of sync and a human needs to know.
    const moveToDeadLetter = db.transaction(() => {
      db.prepare(
        `INSERT INTO dead_letter (job_id, sku, channel, target_quantity, last_error)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(job.id, job.sku, job.channel, job.target_quantity, error)

      db.prepare(
        `UPDATE jobs SET status = 'failed', last_error = ?, updated_at = datetime('now')
          WHERE id = ?`,
      ).run(error, job.id)
    })

    moveToDeadLetter()

    logSync({
      sku: job.sku,
      channel: job.channel,
      intendedQuantity: job.target_quantity,
      result: 'error',
      detail: `gave up after ${job.attempts} attempts: ${error}`,
    })
    return
  }

  const delaySeconds = 2 ** (job.attempts - 1)
  db.prepare(
    `UPDATE jobs
        SET status = 'pending',
            last_error = ?,
            next_attempt_at = datetime('now', ?),
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(error, `+${delaySeconds} seconds`, job.id)
}

/**
 * Do one job.
 *
 * PHASE 3 STOPS HERE. With SYNC_ENABLED false this records what it WOULD have
 * sent and calls nothing. The channel writers arrive in Phases 4 and 5, and
 * plug in exactly where marked below — the queue, the retries and the
 * dead-lettering around them do not change.
 */
async function processJob(job: Job): Promise<void> {
  if (!config.syncEnabled) {
    logSync({
      sku: job.sku,
      channel: job.channel,
      intendedQuantity: job.target_quantity,
      result: 'shadow',
      detail: `would set ${job.channel} ${job.sku} to ${job.target_quantity}`,
    })
    completeJob(job.id)
    return
  }

  // Live mode. Both writers check the allowlist themselves and report a gated
  // write as `skipped` rather than throwing — "not permitted yet" is a normal
  // outcome during Phase 4, not a failure to retry five times.
  const result =
    job.channel === 'shopify'
      ? // The job id is the idempotency key: stable across every retry of this
        // job, distinct from every other write. If a retry follows a timeout
        // where the first attempt may already have landed, Shopify returns that
        // original result instead of applying the change twice.
        await writeShopifyInventory(job.sku, job.target_quantity, `job-${job.id}`)
      : await writeEtsyInventory(job.sku, job.target_quantity, (body) =>
          // The Etsy PUT replaces the whole listing inventory, so the exact
          // body is recorded before it is sent. If a listing is ever damaged,
          // this is the evidence of what did it.
          logSync({
            sku: job.sku,
            channel: 'etsy',
            intendedQuantity: job.target_quantity,
            result: 'ok',
            detail: `PUT body: ${body.slice(0, 900)}`,
          }),
        )

  if (result.skipped) {
    logSync({
      sku: job.sku,
      channel: job.channel,
      intendedQuantity: job.target_quantity,
      result: 'skipped',
      detail: result.detail,
    })
    completeJob(job.id)
    return
  }

  if (!result.ok) {
    // A refusal from the channel is worth retrying: it may be a transient
    // rate limit or a momentary outage.
    failJob(job, result.detail)
    return
  }

  logSync({
    sku: job.sku,
    channel: job.channel,
    intendedQuantity: job.target_quantity,
    result: 'ok',
    detail: result.detail,
  })
  completeJob(job.id)
}

export interface Worker {
  stop: () => void
}

/**
 * Start the single worker.
 *
 * Concurrency is exactly one: the loop awaits each job before looking for the
 * next. That is the race-condition fix, and it is why this is a loop rather
 * than a map over pending jobs.
 */
export function startWorker(log: (message: string) => void): Worker {
  let running = true
  let timer: NodeJS.Timeout | null = null

  // Guards against two ticks overlapping. Concurrency of exactly one is the
  // whole race-condition fix, so a second tick starting while the first is
  // still awaiting a channel write would defeat the design.
  let busy = false

  const schedule = (ms: number): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void tick(), ms)
  }

  const tick = async (): Promise<void> => {
    if (!running || busy) return
    busy = true

    try {
      const job = claimNextJob()

      if (job) {
        try {
          await processJob(job)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          log(`job ${job.id} failed: ${message}`)
          failJob(job, message)
        }

        // Work was found, so look again immediately — there may be more.
        busy = false
        if (running) schedule(0)
        return
      }
    } catch (err) {
      log(`worker error: ${err instanceof Error ? err.message : String(err)}`)
    }

    // Queue empty. Poll again later, or sooner if enqueue() wakes us.
    busy = false
    if (running) schedule(IDLE_POLL_MS)
  }

  // Waking only matters while idle: after finishing a job the worker already
  // re-checks immediately, so it would find new work anyway.
  wakeWorker = () => {
    if (running && !busy) schedule(0)
  }

  void tick()

  return {
    stop: () => {
      running = false
      wakeWorker = null
      if (timer) clearTimeout(timer)
    },
  }
}

/** Queue health, for /health and /status. */
export function queueStats(): Record<string, number> {
  const rows = getDb()
    .prepare(`SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`)
    .all() as Array<{ status: string; n: number }>

  const stats: Record<string, number> = { pending: 0, running: 0, done: 0, failed: 0 }
  for (const row of rows) stats[row.status] = row.n

  stats['dead_letter'] = (
    getDb().prepare(`SELECT COUNT(*) AS n FROM dead_letter WHERE resolved_at IS NULL`).get() as {
      n: number
    }
  ).n

  return stats
}
