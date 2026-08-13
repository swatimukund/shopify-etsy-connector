/**
 * shopify-auth.ts — get a Shopify Admin API token, by hand, in two steps.
 *
 *   npm run shopify:auth              → prints a URL to open in your browser
 *   npm run shopify:auth -- "<url>"   → paste the URL you land on; get a token
 *
 * WHY THIS EXISTS
 *
 * Shopify has retired legacy store-level custom apps, whose token you could
 * simply read off a settings page. Apps now live in the Dev Dashboard, and a
 * Dev Dashboard app issues tokens only through OAuth. So the flow that used to
 * be a copy-paste is now three requests.
 *
 * HOW THIS DIFFERS FROM THE ETSY FLOW
 *
 * Etsy uses PKCE, which replaces the client secret with a one-time proof —
 * necessary because a public client cannot keep a secret. Shopify's Admin API
 * flow is the classic confidential-client exchange: the secret itself proves
 * the app's identity. That is acceptable here because this script runs on your
 * laptop, reading the secret from .env, and never ships anywhere.
 *
 * The token this produces is OFFLINE: it does not expire. That is the whole
 * reason the Shopify side needs no refresh machinery while Etsy does.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { config } from '../config.js'

/** Where the pending `state` waits between step 1 and step 2. Under data/,
 *  which is gitignored. */
const PENDING_PATH = resolve(process.cwd(), 'data/.shopify-oauth.json')

interface Pending {
  state: string
  createdAt: string
}

function requireAppCredentials(): void {
  const missing: string[] = []
  if (!config.shopify.store) missing.push('SHOPIFY_STORE')
  if (!config.shopify.apiKey) missing.push('SHOPIFY_API_KEY')
  if (!config.shopify.apiSecret) missing.push('SHOPIFY_API_SECRET')
  if (missing.length > 0) {
    throw new Error(
      `Missing in .env: ${missing.join(', ')}\n` +
        '  Find the key and secret on your app in the Shopify Dev Dashboard,\n' +
        '  under Configuration / Client credentials.',
    )
  }
}

/** Step 1: build the authorize URL and remember the state. */
function begin(): void {
  requireAppCredentials()

  // CSRF protection: Shopify echoes this back, and step 2 refuses to continue
  // unless it matches.
  const state = randomBytes(16).toString('base64url')

  mkdirSync(dirname(PENDING_PATH), { recursive: true })
  const pending: Pending = { state, createdAt: new Date().toISOString() }
  writeFileSync(PENDING_PATH, JSON.stringify(pending, null, 2), { mode: 0o600 })

  const url = new URL(`https://${config.shopify.store}/admin/oauth/authorize`)
  url.searchParams.set('client_id', config.shopify.apiKey)
  url.searchParams.set('scope', config.shopify.scopes)
  url.searchParams.set('redirect_uri', config.shopify.redirectUri)
  url.searchParams.set('state', state)
  // Empty grant_options means an OFFLINE token — permanent, not tied to a
  // logged-in user session. "per-user" would give an online token that expires
  // with the session, which is wrong for an unattended connector.
  url.searchParams.set('grant_options[]', '')

  console.log('')
  console.log('  STEP 1 — open this in your browser (logged into the store):')
  console.log('')
  console.log(`  ${url.toString()}`)
  console.log('')
  console.log('  The approval screen lists the permissions being requested.')
  console.log('  Check that inventory, orders and locations all appear — if they')
  console.log('  do not, the app config is missing them and no amount of')
  console.log('  re-authorising will help.')
  console.log('')
  console.log('  STEP 2 — after approving, copy the whole URL from the address')
  console.log('  bar and run (quote it — the URL contains & characters):')
  console.log('')
  console.log('    npm run shopify:auth -- "<paste the whole URL here>"')
  console.log('')
  console.log(`  Redirect URI in use: ${config.shopify.redirectUri}`)
  console.log('  This must be listed as an Allowed redirection URL on the app,')
  console.log('  character for character, or Shopify refuses the request.')
  console.log('')
}

/**
 * Verify Shopify's signature on the redirect.
 *
 * Shopify HMACs the callback query string with your client secret, so you can
 * prove the parameters were not tampered with in the browser. Skipping this is
 * a real (if small) hole — and the exact same mechanism secures webhooks in
 * Phase 3, so it is worth meeting here first.
 *
 * The rule: take every parameter EXCEPT hmac, sort by key, join as
 * key=value&key=value, and HMAC-SHA256 that with the secret.
 */
function verifyHmac(params: URLSearchParams): boolean {
  const received = params.get('hmac')
  if (!received) return false

  const pairs: string[] = []
  for (const [key, value] of [...params.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (key === 'hmac' || key === 'signature') continue
    pairs.push(`${key}=${value}`)
  }

  const computed = createHmac('sha256', config.shopify.apiSecret).update(pairs.join('&')).digest('hex')

  const a = Buffer.from(computed, 'utf8')
  const b = Buffer.from(received, 'utf8')
  if (a.length !== b.length) return false

  // Constant-time compare: a plain === leaks, through timing, how much of the
  // signature was correct. Overkill here, standard practice everywhere.
  return timingSafeEqual(a, b)
}

/** Step 2: trade the code for a token. */
async function complete(input: string): Promise<void> {
  requireAppCredentials()

  if (!existsSync(PENDING_PATH)) {
    throw new Error('No pending request found. Run `npm run shopify:auth` first.')
  }

  const pending = JSON.parse(readFileSync(PENDING_PATH, 'utf8')) as Pending

  const trimmed = input.trim()
  if (!trimmed.startsWith('http')) {
    throw new Error('Paste the full redirect URL, not just the code — the signature check needs every parameter.')
  }

  const params = new URL(trimmed).searchParams

  const error = params.get('error')
  if (error) {
    throw new Error(`Shopify refused authorization: ${error} — ${params.get('error_description') ?? ''}`)
  }

  const code = params.get('code')
  if (!code) throw new Error('That URL has no ?code= parameter.')

  if (params.get('state') !== pending.state) {
    throw new Error('State mismatch — this response does not belong to the request we started. Run step 1 again.')
  }

  if (!verifyHmac(params)) {
    throw new Error(
      'HMAC verification FAILED — the redirect parameters do not match their signature.\n' +
        '  Either the URL was altered, or SHOPIFY_API_SECRET in .env belongs to a different app.',
    )
  }

  const response = await fetch(`https://${config.shopify.store}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.shopify.apiKey,
      client_secret: config.shopify.apiSecret,
      code,
    }),
  })

  const text = await response.text()

  if (!response.ok) {
    console.error(`\n  Token exchange failed — HTTP ${response.status}`)
    console.error(`  ${text}\n`)
    console.error('  Most likely causes:')
    console.error('    - the code was already used, or is more than a few minutes old')
    console.error('    - SHOPIFY_API_SECRET does not match SHOPIFY_API_KEY')
    console.error('    - redirect_uri differs from step 1\n')
    process.exitCode = 1
    return
  }

  const tokens = JSON.parse(text) as { access_token?: string; scope?: string }
  rmSync(PENDING_PATH, { force: true })

  const granted = (tokens.scope ?? '').split(',').filter(Boolean)
  const needed = config.shopify.scopes.split(',')
  const missing = needed.filter((scope) => !granted.includes(scope))

  console.log('')
  console.log('  Success. This token does NOT expire.')
  console.log('')
  console.log(`  ${tokens.access_token ?? '(missing)'}`)
  console.log('')
  console.log(`  Granted scopes: ${granted.join(', ') || '(none)'}`)

  if (missing.length > 0) {
    // Worth shouting about: the token works, so everything looks fine until a
    // later phase hits a 403 for a reason that has nothing to do with its code.
    console.log('')
    console.log(`  ⚠ STILL MISSING: ${missing.join(', ')}`)
    console.log('    The app itself does not grant these. Add them to the app in the')
    console.log('    Dev Dashboard under API access scopes, then run this again.')
  } else {
    console.log('  All five required scopes present.')
  }

  console.log('')
  console.log('  Next: put it in .env as SHOPIFY_TOKEN, then')
  console.log('        npm run map:skus -- --dry-run')
  console.log('')
}

const argument = process.argv[2]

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
