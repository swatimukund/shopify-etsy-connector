/**
 * routes/webhooks.ts — the two receivers. Thin on purpose.
 *
 * Each one does exactly four things:
 *   1. verify the signature      — is this really from the channel?
 *   2. record the event          — have I already handled it?
 *   3. extract SKU + quantity    — the channel-specific bit
 *   4. call applySale()          — the shared engine
 *
 * ANSWER FAST
 *
 * Both channels retry when they do not get a prompt 200, and a retry storm
 * during a slow response is its own problem. Everything here is local SQLite
 * work measured in microseconds; the actual channel writes happen later in the
 * worker. So the response is quick without needing to be clever about it.
 *
 * ALWAYS 200 ON A DUPLICATE
 *
 * A duplicate is not an error — it is the retry mechanism working as designed.
 * Returning an error would make the channel retry again, forever.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { config } from '../config.js'
import { verifyEtsyWebhook, verifyShopifyWebhook } from '../lib/hmac.js'
import { applySale } from '../services/apply-sale.js'
import { markEventProcessed, recordEvent } from '../services/store.js'

/** The raw bytes stashed by the content-type parser in server.ts. */
function rawBodyOf(request: FastifyRequest): Buffer {
  return (request as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0)
}

interface ShopifyOrder {
  id?: number
  name?: string
  line_items?: Array<{ sku?: string | null; quantity?: number }>
}

interface EtsyOrderNotification {
  /** Etsy events reference the order rather than embedding it. */
  resource_url?: string
  receipt_id?: number
  transactions?: Array<{ sku?: string | null; quantity?: number; product_id?: number }>
}

export function registerWebhookRoutes(app: FastifyInstance): void {
  // ---------------------------------------------------------------------------
  // Flow B — Shopify sale
  // ---------------------------------------------------------------------------
  app.post('/webhooks/shopify/orders-create', async (request, reply) => {
    const signature = request.headers['x-shopify-hmac-sha256']
    const valid = verifyShopifyWebhook(
      rawBodyOf(request),
      typeof signature === 'string' ? signature : undefined,
      config.shopify.apiSecret,
    )

    if (!valid) {
      // 401 and nothing else. Do not explain what was wrong — an attacker
      // probing the endpoint learns nothing from "bad signature".
      request.log.warn('shopify webhook: signature verification failed')
      return reply.code(401).send({ error: 'invalid signature' })
    }

    const order = request.body as ShopifyOrder

    // Shopify's own order id makes a natural idempotency key. Prefixing by
    // channel keeps it unique if Etsy ever issues the same number.
    const eventId = `shopify:${order.id ?? 'unknown'}`

    if (!recordEvent(eventId, 'shopify', rawBodyOf(request).toString('utf8'))) {
      request.log.info({ eventId }, 'duplicate webhook ignored')
      return reply.code(200).send({ status: 'duplicate' })
    }

    const results = []
    for (const item of order.line_items ?? []) {
      if (!item.sku) {
        // A line item with no SKU cannot be mapped to anything. Common for
        // the 32 Shopify variants that have no SKU.
        request.log.warn({ eventId }, 'line item without SKU — skipped')
        continue
      }
      results.push(applySale(item.sku, item.quantity ?? 1, 'shopify'))
    }

    markEventProcessed(eventId)

    request.log.info({ eventId, order: order.name, lines: results.length }, 'shopify order processed')
    return reply.code(200).send({ status: 'ok', processed: results.length })
  })

  // ---------------------------------------------------------------------------
  // Flow A — Etsy sale
  //
  // NOTE: Etsy's v3 API does not publish a general webhook mechanism, so this
  // endpoint may never be called by Etsy directly. It exists for a relay you
  // control, and because the polling script reuses the same engine underneath.
  // Authentication is therefore a shared secret you set, not an Etsy scheme.
  // ---------------------------------------------------------------------------
  app.post('/webhooks/etsy/order-paid', async (request, reply) => {
    const signature = request.headers['x-connector-secret']
    const valid = verifyEtsyWebhook(
      typeof signature === 'string' ? signature : undefined,
      config.etsy.webhookSecret,
    )

    if (!valid) {
      request.log.warn('etsy webhook: shared secret missing or wrong')
      return reply.code(401).send({ error: 'invalid signature' })
    }

    const body = request.body as EtsyOrderNotification
    const eventId = `etsy:${body.receipt_id ?? 'unknown'}`

    if (!recordEvent(eventId, 'etsy', rawBodyOf(request).toString('utf8'))) {
      request.log.info({ eventId }, 'duplicate webhook ignored')
      return reply.code(200).send({ status: 'duplicate' })
    }

    // A real Etsy notification carries a resource_url rather than the order,
    // meaning a callback to fetch the detail. When transactions are already
    // present — as they are from the poller — use them directly.
    if (!body.transactions) {
      request.log.warn({ eventId, resource_url: body.resource_url }, 'etsy event without transactions')
      markEventProcessed(eventId)
      return reply.code(200).send({ status: 'accepted', note: 'no transactions in payload' })
    }

    const results = []
    for (const transaction of body.transactions) {
      if (!transaction.sku) {
        request.log.warn({ eventId }, 'transaction without SKU — skipped')
        continue
      }
      results.push(applySale(transaction.sku, transaction.quantity ?? 1, 'etsy'))
    }

    markEventProcessed(eventId)

    request.log.info({ eventId, lines: results.length }, 'etsy order processed')
    return reply.code(200).send({ status: 'ok', processed: results.length })
  })
}
