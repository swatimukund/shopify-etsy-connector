/**
 * etsy-refresh.ts — trade the refresh token for a new access token.
 *
 *   npm run etsy:refresh            → print a new access token
 *   npm run etsy:refresh -- --write → and update .env in place
 *
 * WHY THIS BEATS RE-RUNNING etsy:auth
 *
 * The full PKCE flow needs a human: open a browser, log in, approve, copy a
 * URL back. That is fine once, and intolerable every hour.
 *
 * A refresh token skips all of it. One request, no browser, no approval —
 * because you already granted consent and Etsy is simply issuing a new
 * short-lived credential against that standing grant.
 *
 * This is also the exact mechanism Phase 4 needs. There, the connector will
 * call it automatically on a 401 rather than making you type anything. Same
 * request, different trigger.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { config } from '../config.js'

const ENV_PATH = resolve(process.cwd(), '.env')

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
}

/**
 * Replace a single KEY=value line in .env, preserving everything else —
 * comments, ordering, unrelated variables.
 *
 * Deliberately surgical rather than rewriting the file from a parsed object:
 * .env holds every credential you have, and a clumsy rewrite that drops a
 * comment or reorders lines is a bad trade for a little convenience.
 */
function setEnvValue(contents: string, key: string, value: string): string {
  const pattern = new RegExp(`^${key}=.*$`, 'm')
  if (pattern.test(contents)) {
    return contents.replace(pattern, `${key}=${value}`)
  }
  // Absent entirely — append rather than silently doing nothing.
  return `${contents.trimEnd()}\n${key}=${value}\n`
}

async function main(): Promise<void> {
  const write = process.argv.includes('--write')

  if (!config.etsy.apiKey) {
    throw new Error('ETSY_API_KEY is not set in .env')
  }

  if (!config.etsy.refreshToken) {
    throw new Error(
      'ETSY_REFRESH_TOKEN is not set in .env.\n' +
        '\n' +
        '  Run `npm run etsy:auth` once — it prints BOTH tokens. Save the\n' +
        '  refresh token as ETSY_REFRESH_TOKEN, and you will not need the\n' +
        '  browser flow again.',
    )
  }

  const response = await fetch(config.etsy.tokenUrl, {
    method: 'POST',
    // JSON, not form-encoded. Etsy deviates from the OAuth spec here — the
    // same detail that stops Postman's built-in OAuth helper from working.
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: config.etsy.apiKey,
      refresh_token: config.etsy.refreshToken,
    }),
  })

  const text = await response.text()

  if (!response.ok) {
    console.error(`\n  Refresh failed — HTTP ${response.status}`)
    console.error(`  ${text}\n`)
    console.error('  If this says the refresh token is invalid, it has been revoked')
    console.error('  or superseded. Run `npm run etsy:auth` to start over.\n')
    process.exitCode = 1
    return
  }

  const tokens = JSON.parse(text) as TokenResponse

  if (!tokens.access_token) {
    throw new Error(`Etsy returned no access_token: ${text}`)
  }

  if (!write) {
    console.log('')
    console.log(`  New access token (expires in ${tokens.expires_in ?? '?'}s):`)
    console.log('')
    console.log(`  ${tokens.access_token}`)
    if (tokens.refresh_token && tokens.refresh_token !== config.etsy.refreshToken) {
      console.log('')
      console.log('  Etsy also issued a NEW refresh token — save this one too:')
      console.log(`  ${tokens.refresh_token}`)
    }
    console.log('')
    console.log('  Update ETSY_TOKEN in .env, or re-run with --write to do it for you:')
    console.log('    npm run etsy:refresh -- --write')
    console.log('')
    return
  }

  let contents = readFileSync(ENV_PATH, 'utf8')
  contents = setEnvValue(contents, 'ETSY_TOKEN', tokens.access_token)

  // Etsy may rotate the refresh token on use. If it does and we ignore the new
  // one, the next refresh fails — so always store what came back.
  if (tokens.refresh_token) {
    contents = setEnvValue(contents, 'ETSY_REFRESH_TOKEN', tokens.refresh_token)
  }

  writeFileSync(ENV_PATH, contents)

  console.log('')
  console.log(`  .env updated. New access token valid for ${tokens.expires_in ?? '?'}s.`)
  console.log('  Nothing else in the file was touched.')
  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
