/**
 * lib/http.ts — one HTTP helper with retries, used by every channel call.
 *
 * WHY BACKOFF MATTERS HERE
 *
 * Both APIs throttle, and both express it as HTTP 429. The wrong response to a
 * 429 is to retry immediately: that adds load to a service already telling you
 * to stop, and on a shared rate limit it can lock you out for longer. So we
 * wait, doubling each time — 1s, 2s, 4s, 8s.
 *
 * We retry ONLY on things that are plausibly transient:
 *   429  — throttled; the whole point
 *   5xx  — the API is having a bad moment
 *   network errors — DNS blip, dropped connection
 *
 * A 401 or 404 is NOT retried. Your token will not become valid by asking four
 * more times; retrying just delays a clear error message.
 *
 * Phase 1 only reads, so a retry is always safe. That stops being automatic
 * once writes exist — but this project's writes are absolute quantities
 * ("set to 3", never "subtract 1"), which are idempotent, so a retried write
 * lands on the same answer. That is the design decision that makes retrying
 * safe later, and it is worth noticing now.
 */

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface RequestOptions {
  /** How many total attempts before giving up. */
  maxAttempts?: number
  /** Shown in log lines so you can tell which call is struggling. */
  label?: string
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/**
 * Fetch JSON, retrying transient failures with exponential backoff.
 *
 * Returns the parsed body. Throws HttpError on a non-retryable status, or
 * after the final attempt fails.
 */
export async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 5
  const label = options.label ?? url

  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 1s, 2s, 4s, 8s… — computed before the request so both the failure paths
    // below can use it.
    const backoffMs = 1000 * 2 ** (attempt - 1)

    let response: Response
    try {
      response = await fetch(url, init)
    } catch (err) {
      // Network-level failure: no response at all.
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt === maxAttempts) break
      console.warn(`  ${label}: network error (${lastError.message}) — retrying in ${backoffMs}ms`)
      await sleep(backoffMs)
      continue
    }

    if (response.ok) {
      return (await response.json()) as T
    }

    const body = await response.text()

    // 429 carries Retry-After sometimes. Honour it when present — the server
    // knows better than our formula does.
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('Retry-After'))
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs
      if (attempt === maxAttempts) {
        throw new HttpError(429, body, `${label}: still throttled after ${maxAttempts} attempts`)
      }
      console.warn(`  ${label}: throttled (429) — waiting ${waitMs}ms`)
      await sleep(waitMs)
      continue
    }

    if (response.status >= 500) {
      if (attempt === maxAttempts) {
        throw new HttpError(response.status, body, `${label}: server error ${response.status}`)
      }
      console.warn(`  ${label}: ${response.status} — retrying in ${backoffMs}ms`)
      await sleep(backoffMs)
      continue
    }

    // 4xx that isn't 429: a real problem with the request. Fail immediately
    // with the body, which is where both APIs put the useful explanation.
    throw new HttpError(response.status, body, `${label}: HTTP ${response.status} — ${body}`)
  }

  throw new HttpError(0, '', `${label}: failed after ${maxAttempts} attempts — ${lastError?.message ?? 'unknown'}`)
}
