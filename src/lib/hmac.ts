/**
 * lib/hmac.ts — webhook signature verification.
 *
 * WHY THIS IS NOT OPTIONAL
 *
 * A webhook endpoint is a public URL that anyone can POST to. Without a
 * signature check, a stranger who guesses your tunnel address can send
 * "someone bought SKU-1042" and watch your inventory drop. There is no login
 * on a webhook — the signature IS the authentication.
 *
 * Shopify signs the raw request body with your app's API secret and sends the
 * result in X-Shopify-Hmac-Sha256. Recomputing that locally proves two things
 * at once: the sender knows the secret, and the body was not altered.
 *
 * THE RAW BODY MATTERS
 *
 * The hash must cover the EXACT bytes Shopify sent. Parse the JSON and
 * re-serialise it and key order or whitespace can shift, changing the hash and
 * failing every verification. That is why server.ts stashes the untouched
 * buffer on the request before parsing.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Compare two strings without leaking their contents through timing.
 *
 * A normal === returns as soon as it finds a difference, so the time it takes
 * reveals how many leading characters matched. Given enough attempts an
 * attacker can reconstruct a valid signature one character at a time. This
 * always examines every byte.
 */
export function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8')
  const bufferB = Buffer.from(b, 'utf8')
  // Length is not secret, and timingSafeEqual throws on a mismatch.
  if (bufferA.length !== bufferB.length) return false
  return timingSafeEqual(bufferA, bufferB)
}

/**
 * Verify a Shopify webhook.
 *
 * @param rawBody   the untouched request bytes
 * @param signature the X-Shopify-Hmac-Sha256 header (base64)
 * @param secret    your app's API secret key
 */
export function verifyShopifyWebhook(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !secret) return false
  const computed = createHmac('sha256', secret).update(rawBody).digest('base64')
  return safeEqual(computed, signature)
}

/**
 * Verify an Etsy webhook.
 *
 * Etsy's v3 API does not publish a general webhook mechanism the way Shopify
 * does, so there is no documented signature scheme to implement. This checks a
 * shared secret you configure yourself — appropriate if you end up receiving
 * Etsy events through a relay you control (Zapier, a Cloudflare Worker, your
 * own poller posting inward).
 *
 * When no secret is configured this returns false, so the endpoint refuses
 * everything rather than accepting anything. Failing closed is the only sane
 * default for an endpoint that moves inventory.
 */
export function verifyEtsyWebhook(signature: string | undefined, secret: string): boolean {
  if (!secret) return false
  if (!signature) return false
  return safeEqual(signature, secret)
}
