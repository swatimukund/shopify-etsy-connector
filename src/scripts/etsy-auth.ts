/**
 * etsy-auth.ts — get an Etsy OAuth token, by hand, in two steps.
 *
 *   npm run etsy:auth              → prints a URL to open in your browser
 *   npm run etsy:auth -- "<url>"   → paste the URL you land on; get a token
 *
 * WHY THIS EXISTS
 *
 * Postman's OAuth 2.0 helper cannot finish Etsy's flow. The authorize step
 * works, but the token exchange fails, because Postman sends the standard
 * form-encoded body while Etsy's token endpoint wants JSON. Etsy deviates from
 * the OAuth spec here and Postman has no setting for it.
 *
 * WHAT PKCE IS, IN ONE PARAGRAPH
 *
 * Ordinary OAuth proves the app's identity with a client_secret at the token
 * exchange. An app that can't keep a secret (a mobile app, a CLI, this script)
 * has nowhere safe to put one. PKCE replaces it with a proof you invent per
 * attempt: generate a random `code_verifier`, send only its SHA-256 hash (the
 * `code_challenge`) when you ask for authorization, then reveal the verifier
 * when you redeem the code. Anyone who steals the code off the redirect URL
 * still can't use it — they never saw the verifier. The secret is one-use and
 * never stored, which is why no client_secret appears anywhere below.
 *
 * This is a deliberately manual, one-token-at-a-time tool. The unattended
 * version — storing the refresh token and renewing before expiry — is Phase 4
 * work, and it can reuse the exchange logic here.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { config, requireCredentials } from '../config.js'

/**
 * Where the pending verifier waits between step 1 and step 2.
 *
 * It has to survive the gap because the two steps are separate runs of this
 * script. It lives under data/ which is gitignored — the verifier is a
 * short-lived secret and must never be committed.
 */
const PENDING_PATH = resolve(process.cwd(), 'data/.etsy-pkce.json')

interface Pending {
  verifier: string
  state: string
  createdAt: string
}

/**
 * base64url: base64 with three substitutions — '+'→'-', '/'→'_', and no '='
 * padding. Standard base64 would break when placed in a URL. Node does this
 * natively; doing it by hand is a classic source of an opaque `invalid_grant`.
 */
function base64url(input: Buffer): string {
  return input.toString('base64url')
}

/** Step 1: build the authorize URL and remember the verifier. */
function begin(): void {
  requireCredentials('ETSY_API_KEY')

  // 32 random bytes → 43 base64url chars, inside the spec's 43–128 range.
  const verifier = base64url(randomBytes(32))

  // The challenge is what Etsy sees now. The verifier stays here until step 2.
  const challenge = base64url(createHash('sha256').update(verifier).digest())

  // `state` is CSRF protection: Etsy echoes it back, and step 2 refuses to
  // continue unless it matches what we sent.
  const state = base64url(randomBytes(16))

  mkdirSync(dirname(PENDING_PATH), { recursive: true })
  const pending: Pending = { verifier, state, createdAt: new Date().toISOString() }
  writeFileSync(PENDING_PATH, JSON.stringify(pending, null, 2), { mode: 0o600 })

  const url = new URL(config.etsy.authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.etsy.apiKey)
  url.searchParams.set('redirect_uri', config.etsy.redirectUri)
  url.searchParams.set('scope', config.etsy.scopes)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')

  // URLSearchParams encodes a space as '+'. That is legal in a query string,
  // but Etsy's documented form uses %20 and it is not worth gambling on their
  // parser. Only the scope contains spaces; every other value here is
  // base64url or already percent-encoded, so a blanket swap is safe.
  url.search = url.search.replace(/\+/g, '%20')

  console.log('')
  console.log('  STEP 1 — open this in your normal browser:')
  console.log('')
  console.log(`  ${url.toString()}`)
  console.log('')
  console.log('  Log into Etsy there FIRST if you are not already — arriving')
  console.log('  with a live session avoids the bot check that blocks embedded')
  console.log('  browsers.')
  console.log('')
  console.log('  After you approve, the browser lands on a page that may just')
  console.log('  say "authenticated". Ignore the page. Copy the full URL from')
  console.log('  the ADDRESS BAR — it carries the code we need.')
  console.log('')
  console.log('  STEP 2 — then run (quote it, the URL contains & characters):')
  console.log('')
  console.log('    npm run etsy:auth -- "<paste the whole URL here>"')
  console.log('')
  console.log(`  Redirect URI in use: ${config.etsy.redirectUri}`)
  console.log('  It must match one registered on your Etsy app, character for character.')
  console.log('')
}

/** Pull the code out of a pasted redirect URL, or accept a bare code. */
function extract(input: string): { code: string; state: string | null } {
  const trimmed = input.trim()

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const params = new URL(trimmed).searchParams

    // Etsy reports a refusal on the redirect too — surface it rather than
    // failing later with something cryptic.
    const error = params.get('error')
    if (error) {
      throw new Error(`Etsy refused authorization: ${error} — ${params.get('error_description') ?? ''}`)
    }

    const code = params.get('code')
    if (!code) {
      throw new Error('That URL has no ?code= parameter. Copy the full address you landed on.')
    }
    return { code, state: params.get('state') }
  }

  return { code: trimmed, state: null }
}

/** Step 2: trade the code plus the verifier for tokens. */
async function complete(input: string): Promise<void> {
  requireCredentials('ETSY_API_KEY')

  if (!existsSync(PENDING_PATH)) {
    throw new Error('No pending request found. Run `npm run etsy:auth` first.')
  }

  const pending = JSON.parse(readFileSync(PENDING_PATH, 'utf8')) as Pending
  const { code, state } = extract(input)

  // Only meaningful when a full URL was pasted; a bare code carries no state.
  if (state !== null && state !== pending.state) {
    throw new Error('State mismatch — this response does not belong to the request we started. Run step 1 again.')
  }

  // JSON, not form-encoded. This is the exact detail Postman gets wrong.
  const response = await fetch(config.etsy.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: config.etsy.apiKey,
      redirect_uri: config.etsy.redirectUri,
      code,
      // The proof. Etsy hashes this and compares it to the challenge from step 1.
      code_verifier: pending.verifier,
    }),
  })

  const text = await response.text()

  if (!response.ok) {
    console.error(`\n  Token exchange failed — HTTP ${response.status}`)
    console.error(`  ${text}\n`)
    console.error('  Most likely causes, in order:')
    console.error('    - the code was already used, or is older than a few minutes')
    console.error('    - redirect_uri differs from step 1 or from the app registration')
    console.error('    - step 1 was re-run after you opened the URL, replacing the verifier\n')
    process.exitCode = 1
    return
  }

  const tokens = JSON.parse(text) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }

  // The verifier is single-use. Delete it so a stale one can't be reused.
  rmSync(PENDING_PATH, { force: true })

  const userId = (tokens.access_token ?? '').split('.')[0] ?? ''

  console.log('')
  console.log('  Success. Two different tokens came back — they are not interchangeable:')
  console.log('')
  console.log(`  ACCESS TOKEN  (expires in ${tokens.expires_in ?? '?'}s — about an hour)`)
  console.log(`  ${tokens.access_token ?? '(missing)'}`)
  console.log('')
  console.log('  REFRESH TOKEN (long-lived — KEEP THIS)')
  console.log(`  ${tokens.refresh_token ?? '(missing)'}`)
  console.log('')
  console.log(`  Your Etsy user id: ${userId}  (the part before the dot)`)
  console.log('')
  console.log('  Next:')
  console.log('    1. Put the ACCESS token in .env as ETSY_TOKEN')
  console.log('    2. Put it in Postman as etsy_token — CURRENT VALUE column')
  console.log('    3. Run Etsy > 2. Who am I to confirm a 200')
  console.log('')
  console.log('  Save the refresh token somewhere safe. Phase 4 uses it to renew')
  console.log('  access tokens unattended — without that, the connector dies hourly.')
  console.log('')
}

const argument = process.argv[2]

// A stack trace is noise for a tool you run by hand — the message is the whole
// point. Real bugs still surface, just without the ceremony.
try {
  if (argument === undefined || argument === '') {
    begin()
  } else {
    await complete(argument)
  }
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
