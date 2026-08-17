/**
 * send-test-webhook.ts — fire a correctly-signed fake order at the connector.
 *
 *   npm run webhook:test -- A-4990
 *   npm run webhook:test -- A-4990 2
 *   npm run webhook:test -- A-4990 1 https://connector.anmious.cloud
 *
 * WHY THIS BEATS PLACING A REAL ORDER FIRST
 *
 * A real order on a quantity-1 saree takes it to zero and pulls it from your
 * storefront. That is a real consequence for a test you are running to find
 * out whether your code works.
 *
 * This exercises everything the connector does — signature verification,
 * the events idempotency check, applySale, the fan-out, the queue, the worker
 * and the shadow log — while touching NEITHER channel. It builds the same
 * payload shape Shopify sends and signs it with the same secret Shopify uses,
 * so the receiver cannot tell the difference.
 *
 * WHAT IT DOES NOT PROVE
 *
 * That Shopify can reach you. Only a real order proves the delivery path:
 * DNS, TLS, the proxy, and the subscription being registered correctly. Do
 * this one first, then one real order.
 *
 * It DOES change your local stock table, since that is the point. Re-seed
 * afterwards with `npm run seed:stock`.
 */

import { createHmac } from 'node:crypto'
import { config, requireCredentials } from '../config.js'

interface ShopifyLineItem {
  id: number
  sku: string
  quantity: number
  title: string
}

function buildOrder(sku: string, quantity: number): Record<string, unknown> {
  // A unique id per run, so the events table treats each as a new order.
  // Re-running with the same id is itself a useful test — the second one
  // should be reported as a duplicate — but the default should be a fresh
  // event rather than a confusing no-op.
  const orderId = Date.now()

  const lineItem: ShopifyLineItem = {
    id: orderId + 1,
    sku,
    quantity,
    title: `TEST — ${sku}`,
  }

  // Only the fields the receiver actually reads, plus enough context to be
  // recognisable in the events table three weeks from now.
  return {
    id: orderId,
    name: `#TEST-${orderId}`,
    created_at: new Date().toISOString(),
    test: true,
    note: 'Synthetic order from npm run webhook:test — not a real sale',
    line_items: [lineItem],
  }
}

async function main(): Promise<void> {
  requireCredentials('SHOPIFY_STORE')

  const sku = process.argv[2]
  const quantity = Number(process.argv[3] ?? '1')
  const baseUrl = process.argv[4] ?? config.publicUrl ?? ''

  if (!sku) {
    throw new Error(
      'Give a SKU:\n' +
        '    npm run webhook:test -- A-4990\n' +
        '    npm run webhook:test -- A-4990 1 https://connector.anmious.cloud',
    )
  }

  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error(`Quantity must be a positive integer, got: ${process.argv[3]}`)
  }

  if (!baseUrl) {
    throw new Error(
      'No target URL. Pass one as the third argument, or set PUBLIC_URL in .env.\n' +
        '    npm run webhook:test -- A-4990 1 http://127.0.0.1:3000',
    )
  }

  if (!config.shopify.apiSecret) {
    throw new Error(
      'SHOPIFY_API_SECRET is not set — without it the payload cannot be signed,\n' +
        '  and the connector would (correctly) reject it as forged.',
    )
  }

  const url = `${baseUrl.replace(/\/+$/, '')}/webhooks/shopify/orders-create`
  const payload = JSON.stringify(buildOrder(sku, quantity))

  // Sign the EXACT bytes being sent. Serialise once and reuse that string —
  // signing one serialisation and sending another is the classic way to make
  // a correct implementation fail.
  const signature = createHmac('sha256', config.shopify.apiSecret)
    .update(Buffer.from(payload, 'utf8'))
    .digest('base64')

  console.log('')
  console.log(`  POST ${url}`)
  console.log(`  SKU ${sku} × ${quantity}, signed with SHOPIFY_API_SECRET`)
  console.log('')

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Hmac-Sha256': signature,
      'X-Shopify-Topic': 'orders/create',
      'X-Shopify-Shop-Domain': config.shopify.store,
    },
    body: payload,
  })

  const text = await response.text()

  console.log(`  HTTP ${response.status}`)
  console.log(`  ${text}`)
  console.log('')

  if (response.status === 401) {
    console.log('  401 means the signature was rejected. The secret used here does not')
    console.log('  match the one the connector is running with — check SHOPIFY_API_SECRET')
    console.log('  locally against the deployed .env.')
  } else if (response.ok) {
    console.log('  Now check what it decided:')
    console.log('    npm run db:inspect')
    console.log('  or on the VPS:')
    console.log('    docker exec shopify-etsy-connector node dist/db/inspect.js')
    console.log('')
    console.log('  Expect a sync_log row saying what it WOULD have sent to Etsy,')
    console.log('  and a jobs row marked done. Nothing was sent to either channel.')
    console.log('')
    console.log('  Restore your master afterwards with:  npm run seed:stock')
  }

  console.log('')
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
