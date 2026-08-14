/**
 * register-webhooks.ts — tell Shopify where to deliver order events.
 *
 *   npm run webhooks -- list
 *   npm run webhooks -- register https://connector.anmious.cloud
 *   npm run webhooks -- delete gid://shopify/WebhookSubscription/123
 *
 * WHY THIS SCRIPT EXISTS INSTEAD OF THE ADMIN UI
 *
 * You can create webhooks by hand under Settings > Notifications, and it will
 * not work here. Those are signed with the SHOP's notification secret, while
 * webhooks created by an app are signed with that app's API secret — the one
 * in SHOPIFY_API_SECRET, which is what lib/hmac.ts verifies against.
 *
 * Register through the UI and every delivery arrives with a signature your
 * connector considers invalid, returning 401 to Shopify forever. The symptom
 * (nothing works, no useful error) is miserable to diagnose, so this script
 * exists to make the right thing the easy thing.
 *
 * WHICH TOPIC
 *
 * Only ORDERS_CREATE for now — a sale is what moves inventory.
 *
 * INVENTORY_LEVELS_UPDATE is tempting, since it would catch manual edits in
 * the Shopify admin. It is deliberately left out until Phase 6: once the
 * connector writes to Shopify, its own writes fire that webhook, and without
 * care that becomes a feedback loop where a write triggers an event that
 * triggers a write.
 */

import { requireCredentials, config } from '../config.js'
import { shopifyGraphql } from '../channels/shopify.js'
import { renderTable } from '../lib/table.js'

/** The path our receiver listens on — see routes/webhooks.ts. */
const CALLBACK_PATH = '/webhooks/shopify/orders-create'
const TOPIC = 'ORDERS_CREATE'

const LIST_QUERY = `
{
  webhookSubscriptions(first: 50) {
    edges {
      node {
        id
        topic
        createdAt
        endpoint {
          __typename
          ... on WebhookHttpEndpoint { callbackUrl }
        }
      }
    }
  }
}`

const CREATE_MUTATION = `
mutation CreateWebhook($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription {
      id
      topic
      endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } }
    }
    userErrors { field message }
  }
}`

const DELETE_MUTATION = `
mutation DeleteWebhook($id: ID!) {
  webhookSubscriptionDelete(id: $id) {
    deletedWebhookSubscriptionId
    userErrors { field message }
  }
}`

interface Subscription {
  id: string
  topic: string
  createdAt?: string
  endpoint: { __typename: string; callbackUrl?: string }
}

async function listSubscriptions(): Promise<Subscription[]> {
  const body = await shopifyGraphql<{
    webhookSubscriptions: { edges: Array<{ node: Subscription }> }
  }>(LIST_QUERY)

  return (body.data?.webhookSubscriptions.edges ?? []).map((edge) => edge.node)
}

async function list(): Promise<void> {
  const subscriptions = await listSubscriptions()

  console.log('')
  console.log(`  Webhook subscriptions on ${config.shopify.store}`)
  console.log('')

  if (subscriptions.length === 0) {
    console.log('  None registered. Shopify is not notifying this connector of anything.')
    console.log('')
    console.log('  Register one with:')
    console.log('    npm run webhooks -- register https://your-public-url')
    console.log('')
    return
  }

  console.log(
    renderTable(
      subscriptions.map((sub) => ({
        topic: sub.topic,
        callback: sub.endpoint.callbackUrl ?? `(${sub.endpoint.__typename})`,
        created: sub.createdAt?.slice(0, 10) ?? '',
        id: sub.id.split('/').pop() ?? '',
      })),
      { maxCell: 60 },
    ),
  )
  console.log('')
}

async function register(baseUrl: string): Promise<void> {
  // Trailing slashes would produce a double slash in the path. Shopify would
  // accept the registration and then deliver to a URL that 404s.
  const callbackUrl = `${baseUrl.replace(/\/+$/, '')}${CALLBACK_PATH}`

  if (!callbackUrl.startsWith('https://')) {
    throw new Error(
      `Callback must be HTTPS, got: ${callbackUrl}\n` +
        '  Shopify refuses plain HTTP, and webhook payloads carry customer data.',
    )
  }

  // Registering the same topic and URL twice creates a duplicate subscription,
  // which means every order arrives twice. Harmless — the events table catches
  // it — but pointless load, so check first.
  const existing = await listSubscriptions()
  const duplicate = existing.find(
    (sub) => sub.topic === TOPIC && sub.endpoint.callbackUrl === callbackUrl,
  )

  if (duplicate) {
    console.log('')
    console.log(`  Already registered — nothing to do.`)
    console.log(`  ${TOPIC} → ${callbackUrl}`)
    console.log('')
    return
  }

  const body = await shopifyGraphql<{
    webhookSubscriptionCreate: {
      webhookSubscription: Subscription | null
      userErrors: Array<{ field: string[] | null; message: string }>
    }
  }>(CREATE_MUTATION, {
    topic: TOPIC,
    sub: { callbackUrl, format: 'JSON' },
  })

  const result = body.data?.webhookSubscriptionCreate
  const errors = result?.userErrors ?? []

  if (errors.length > 0) {
    // userErrors is where Shopify puts refusals — an unreachable URL, a
    // missing scope, an invalid topic. HTTP status stays 200, so this must be
    // read explicitly.
    console.error('')
    console.error('  Shopify refused the registration:')
    for (const error of errors) {
      console.error(`    ${error.field?.join('.') ?? ''} ${error.message}`)
    }
    console.error('')
    console.error('  Common causes:')
    console.error('    - the URL is not publicly reachable over HTTPS right now')
    console.error('    - the token lacks read_orders')
    console.error('')
    process.exitCode = 1
    return
  }

  console.log('')
  console.log('  Registered.')
  console.log(`  ${TOPIC} → ${callbackUrl}`)
  console.log('')
  console.log('  Shopify will now POST every new order there. Watch it work with:')
  console.log('    npm run db:inspect          (look at events and sync_log)')
  console.log('')
  console.log('  A test order in your store is the fastest way to confirm the whole')
  console.log('  path end to end — signature, idempotency, queue and all.')
  console.log('')
}

async function remove(id: string): Promise<void> {
  // Accept either the full gid or just the numeric tail.
  const fullId = id.startsWith('gid://') ? id : `gid://shopify/WebhookSubscription/${id}`

  const body = await shopifyGraphql<{
    webhookSubscriptionDelete: {
      deletedWebhookSubscriptionId: string | null
      userErrors: Array<{ message: string }>
    }
  }>(DELETE_MUTATION, { id: fullId })

  const result = body.data?.webhookSubscriptionDelete
  if (result?.userErrors?.length) {
    console.error(`\n  Could not delete: ${result.userErrors.map((e) => e.message).join('; ')}\n`)
    process.exitCode = 1
    return
  }

  console.log(`\n  Deleted ${result?.deletedWebhookSubscriptionId ?? fullId}\n`)
}

async function main(): Promise<void> {
  requireCredentials('SHOPIFY_STORE', 'SHOPIFY_TOKEN')

  const command = process.argv[2] ?? 'list'
  const argument = process.argv[3]

  switch (command) {
    case 'list':
      await list()
      break

    case 'register': {
      const baseUrl = argument ?? config.publicUrl
      if (!baseUrl) {
        throw new Error(
          'Give the public base URL, or set PUBLIC_URL in .env:\n' +
            '    npm run webhooks -- register https://connector.example.com',
        )
      }
      await register(baseUrl)
      break
    }

    case 'delete':
      if (!argument) throw new Error('Give the subscription id to delete (see `list`).')
      await remove(argument)
      break

    default:
      throw new Error(`Unknown command: ${command}. Use list, register or delete.`)
  }
}

try {
  await main()
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
