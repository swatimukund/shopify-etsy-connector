/**
 * services/etsy-token.ts — keep a working Etsy access token, unattended.
 *
 * THE PROBLEM THIS SOLVES
 *
 * Etsy access tokens die after one hour. A value pasted into .env is therefore
 * useless to a deployed connector: correct at deploy time, expired before the
 * first sale. Any long-running Etsy integration must mint its own.
 *
 * Refreshing needs no browser and no approval screen — consent was granted
 * once, during the PKCE flow, and the refresh token represents that standing
 * grant.
 *
 * WHY THE TOKEN IS PERSISTED TO A FILE
 *
 * Etsy issues a NEW refresh token on each refresh. Keep only the old one and
 * the next refresh fails, sending you back to the browser flow. Holding it in
 * memory alone would lose it on every container restart.
 *
 * The file lives in the data directory — the same mounted volume as the
 * database — so it survives deploys, and is written 0600 because it holds a
 * long-lived credential.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { config } from '../config.js'

/** Alongside the database, so one volume carries all persistent state. */
const TOKEN_PATH = join(dirname(config.db.path), 'etsy-token.json')

interface StoredToken {
  accessToken: string
  refreshToken: string
  /** Epoch milliseconds. */
  expiresAt: number
}

let cached: StoredToken | null = null

function load(): StoredToken | null {
  if (cached) return cached
  if (!existsSync(TOKEN_PATH)) return null
  try {
    cached = JSON.parse(readFileSync(TOKEN_PATH, 'utf8')) as StoredToken
    return cached
  } catch {
    // A corrupt file must not be fatal — fall back to .env and refresh.
    return null
  }
}

function save(token: StoredToken): void {
  mkdirSync(dirname(TOKEN_PATH), { recursive: true })
  writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2), { mode: 0o600 })
  cached = token
}

/**
 * Exchange the refresh token for a fresh access token.
 *
 * Same request as `npm run etsy:refresh`, called automatically instead of by
 * hand. JSON body, not form-encoded — Etsy deviates from the OAuth spec here.
 */
export async function refreshEtsyToken(): Promise<string> {
  const stored = load()
  const refreshToken = stored?.refreshToken || config.etsy.refreshToken

  if (!refreshToken) {
    throw new Error(
      'No Etsy refresh token available.\n' +
        '  Run `npm run etsy:auth` locally, then set ETSY_REFRESH_TOKEN.',
    )
  }

  const response = await fetch(config.etsy.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: config.etsy.apiKey,
      refresh_token: refreshToken,
    }),
  })

  const text = await response.text()
  if (!response.ok) {
    throw new Error(
      `Etsy token refresh failed (HTTP ${response.status}): ${text}\n` +
        '  If the refresh token was revoked or superseded, run `npm run etsy:auth` again.',
    )
  }

  const body = JSON.parse(text) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }

  if (!body.access_token) throw new Error(`Etsy returned no access_token: ${text}`)

  save({
    accessToken: body.access_token,
    // Etsy may rotate this. Storing whatever came back is what keeps the next
    // refresh working.
    refreshToken: body.refresh_token || refreshToken,
    // Refresh a minute early rather than discovering expiry mid-request.
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - 60_000,
  })

  return body.access_token
}

/**
 * The token to use right now, refreshing if needed.
 *
 * Order of preference:
 *   1. a stored token that has not expired
 *   2. a refresh, if we hold a refresh token
 *   3. ETSY_TOKEN from .env — the local-development path, where you paste one
 *      in by hand and re-run etsy:auth when it dies
 */
export async function getEtsyAccessToken(): Promise<string> {
  const stored = load()

  if (stored && stored.expiresAt > Date.now()) return stored.accessToken

  const canRefresh = Boolean(stored?.refreshToken || config.etsy.refreshToken)
  if (canRefresh) return refreshEtsyToken()

  if (config.etsy.token) return config.etsy.token

  throw new Error(
    'No usable Etsy credential. Set ETSY_TOKEN (expires hourly) or\n' +
      '  ETSY_REFRESH_TOKEN (renews itself) in .env.',
  )
}

/** Force the next call to refresh — used after a 401. */
export function invalidateEtsyToken(): void {
  const stored = load()
  if (stored) save({ ...stored, expiresAt: 0 })
}
