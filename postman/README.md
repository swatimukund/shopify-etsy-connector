# Postman recon — before Phase 1

Prove the credentials work **here** before any connector code depends on them.
When a request fails in Postman you know it's the credential or the scope; when
it fails in code after Postman succeeded, you know it's the code. Keeping those
two failures apart saves hours.

Every request in this collection is a **GET** (plus one GraphQL query, which is
a POST that only reads). Nothing writes.

---

## Setup

1. **Import both files** into Postman — `Import` → select
   `shopify-etsy-connector.postman_collection.json` and
   `local.postman_environment.example.json`.
2. **Rename the environment** to drop `— EXAMPLE`, so you don't confuse it with
   the committed template.
3. **Select it** in the environment dropdown (top right). Requests fail with
   unresolved `{{variables}}` if you skip this.
4. Fill in the values as you obtain them.

### Where secrets go

Secrets belong in the **environment**, never in the collection.

The collection file is committed to git; environment files are gitignored
except the `.example` one. That mirrors the `.env` / `.env.example` split
already in the project. Setting the type to `secret` also masks the value in
Postman's UI.

> If you ever export an environment to share it, Postman includes the values.
> Don't commit that file.

---

## Order to run things

The requests are numbered, and later ones depend on variables the earlier ones
save automatically (`shopify_location_id`, `etsy_shop_id`, `etsy_listing_id`).
Run them top to bottom the first time.

Open **Postman's Console** (`View → Show Postman Console`, or ⌥⌘C) before you
start — the scripts print the interesting parts there: SKUs, quantities, ids,
rate-limit headroom, and warnings about variants with no SKU.

### Shopify — two routes to the same token

Whichever route you take, you end up with **one Admin API access token**, and
that single string is all the collection needs. It goes in `shopify_token` and
is sent as the `X-Shopify-Access-Token` header on every request.

**Route A — Develop apps (no OAuth).** Simplest, and the one this project
assumes:

1. Admin → Settings → Apps and sales channels → Develop apps → Create an app
2. Scopes: `read_products`, `read_orders`, `read_inventory`, `write_inventory`,
   `read_locations`
3. **Install** the app, then reveal the Admin API access token (`shpat_…`)

> The token is shown **once**. If you lose it you must reinstall the app.

**Route B — the OAuth exchange.** The standard flow for a distributed app, and
what you're doing manually if you POST to:

```
https://{shop}.myshopify.com/admin/oauth/access_token
```

You send `client_id` + `client_secret` + `code`, and get back
`{ "access_token": "...", "scope": "..." }`. The `code` is single-use and comes
from the browser redirect after `/admin/oauth/authorize`.

The result is the same *kind* of credential as Route A — an offline Admin API
access token that **does not expire**. So if you already have one this way, you
are done: paste it into `shopify_token`. Nothing else about the collection or
the connector changes.

Either way, set `shopify_store` to the myshopify hostname (no `https://`, no
trailing slash) and run request 1. That request is the arbiter — a 200 means
the token is good, regardless of how you got it.

### Etsy — the ping works before OAuth

Etsy needs two things on most calls: the API key **and** an OAuth token. Do
them in that order, because it isolates the failures.

1. Register at <https://www.etsy.com/developers/register> to get the keystring
2. Put it in `etsy_api_key`
3. Run **Etsy → 1. Ping** — this needs only the key

A 200 there means your key is good and you can move on to the token. A failure
means there is no point touching OAuth yet.

---

## Getting an Etsy token without writing the PKCE flow

Etsy has no simple "copy your token" button — it requires OAuth 2.0 with PKCE.
The connector will implement that eventually, but **Postman can do the whole
flow for you now**, which is the fastest way to a working token.

First, in the Etsy developer portal, add this as a callback URL for your app:

```
https://oauth.pstmn.io/v1/callback
```

Then in Postman, on the **Etsy folder** → `Authorization` tab, choose
**OAuth 2.0** and fill in:

| Field | Value |
|---|---|
| Grant type | `Authorization Code (With PKCE)` |
| Callback URL | `https://oauth.pstmn.io/v1/callback` |
| Auth URL | `https://www.etsy.com/oauth/connect` |
| Access Token URL | `https://api.etsy.com/v3/public/oauth/token` |
| Client ID | your keystring (same as `etsy_api_key`) |
| Client Secret | *(leave empty — PKCE replaces it)* |
| Code Challenge Method | `SHA-256` |
| Scope | `listings_r listings_w transactions_r shops_r` |
| Client Authentication | `Send client credentials in body` |

Click **Get New Access Token** → authorise in the browser → copy the token
into the `etsy_token` environment variable.

### Two things that will bite you

**The token expires in one hour.** If request 2 worked this morning and 401s
now, that's why. Just get a new one. This short life is exactly why a
refresh-token store has to exist before Phase 4 — a connector that dies hourly
is not a connector.

**Keep the refresh token.** When Postman shows the token response it also
returns a `refresh_token`, which lasts far longer and is what the code will
eventually use to mint new access tokens unattended. Worth saving somewhere
safe now so you can see the shape of it.

---

## The vocabulary (this is the confusing part)

Both platforms use the word "key" and "token" for different things, and they
use *different names for identical concepts*. Here is the whole map.

| Concept | Shopify calls it | Etsy calls it | What it's for |
|---|---|---|---|
| App's public id | **API key** / Client ID | **Keystring** | Names your app. Not secret |
| App's password | **API secret key** / Client secret | **Shared secret** | Proves the app is really yours |
| One-time code | `code` | `code` | Handed over in a redirect, swapped for a token. Dies in minutes |
| The working credential | **Admin API access token** (`shpat_…`) | **OAuth access token** (`12345.abc…`) | Sent on **every** API call |
| Renewal credential | *(none needed)* | **Refresh token** | Buys a new access token when the old one dies |

The mental model that makes it click:

> **Client id + secret identify the APP. The access token identifies a
> PERMISSION — this app, on this shop, with these scopes.**
>
> You use the id and secret **once** to obtain a token. You use the token on
> **every single call** afterwards.

So the client secret is not a thing you send with API requests. It buys you the
token, then steps back. (It has one more job in Phase 3 — see below.)

### The one difference that actually affects the code

| | Shopify | Etsy |
|---|---|---|
| Sent as | `X-Shopify-Access-Token: <token>` | `Authorization: Bearer <token>` |
| Also needs | nothing else | `x-api-key: <keystring>` **as well** |
| Lifetime | does not expire | **1 hour** |
| Renewal | none | refresh token |

Two consequences worth internalising:

**Etsy sends two credentials on every call.** Most APIs want only the bearer
token; Etsy wants the keystring alongside it. Miss the `x-api-key` header and
you get a 401 that looks like a bad token but isn't.

**Etsy's 1-hour expiry is a design constraint, not a nuisance.** A connector
whose credential dies every hour cannot run unattended, which is why a
refresh-token store must exist before Phase 4. Shopify has no equivalent
problem — its offline token just keeps working.

### Don't throw away the Shopify client secret

You don't need it for any request in this collection. You **will** need it in
Phase 3: Shopify signs each webhook with your app's secret and sends the
signature in `X-Shopify-Hmac-Sha256`. Verifying that is what stops anyone who
finds your webhook URL from posting fake orders at it.

Save it somewhere now. It's much easier than retrieving it later.

## What each request is really for

| Request | What it proves | Why Phase 1+ needs it |
|---|---|---|
| Shopify 1. Auth check | The token is valid | Fail fast, one header, no ambiguity |
| Shopify 2. Locations | You can read locations | `location_id` is half of every inventory write |
| Shopify 3. Products (GraphQL) | You can read SKU + inventory_item_id + qty | Exactly the three fields Phase 1 collects |
| Shopify 3b. Products (REST) | Whether REST products still answers | Decides how Phase 1 gets written |
| Shopify 4. Inventory levels | You can read quantities at a location | The read that mirrors the Phase 4 write |
| Shopify 5. Rate limit | Where the ceiling is | Phase 1 paginates a whole catalogue |
| Etsy 1. Ping | The API key is valid | Separates key failures from OAuth failures |
| Etsy 2. Who am I | The OAuth token is valid | Yields `user_id` / `shop_id` |
| Etsy 3. My shop | Fallback for `shop_id` | Needed by every shop-scoped call |
| Etsy 4. Active listings | You can read listings | `listing_id` for `sku_map` |
| Etsy 5. Listing inventory | You can read SKU + `product_id` + qty | **The object Phase 5 must PUT back intact** |
| Etsy 6. Receipts | You can read orders | Shows where the SKU sits in a real order (Flow A) |

---

## Reading the failures

| Status | Shopify | Etsy |
|---|---|---|
| 401 | Bad or revoked token | Missing/expired token, or missing `x-api-key` |
| 403 | Token valid, scope missing | Scope missing, or app not approved |
| 404 | Wrong store domain, or endpoint retired on this API version | Wrong id in the path |
| 429 | Throttled — honour `Retry-After` | Throttled — back off |

A **GraphQL 200 is not automatically a success.** Shopify returns 200 with an
`errors` array for scope and query problems, which is why request 3 asserts on
the body rather than the status. The same trap is waiting in Phase 1 code.

---

## When everything is green

Note these down — they are the first rows of `sku_map`:

- Shopify: `inventory_item_id` + `location_id` per SKU
- Etsy: `listing_id` + `product_id` per SKU

Then fill in the same credentials in `.env` (`cp .env.example .env`) and check
that `GET http://127.0.0.1:3000/health` shows an empty `missing` list. At that
point the connector itself can reach both worlds, and Phase 1 can be written.
