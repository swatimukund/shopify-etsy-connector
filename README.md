# Shopify ⇄ Etsy inventory connector

Keeps stock in step across two shops that sell the same one-of-a-kind items.

**Status: live.** Writes are enabled (`SYNC_ENABLED=true`) and the first real
sale — on Etsy — has gone through it.

The story behind it — the problem, the decisions and what went wrong on the way
to live — is in [docs/CASE-STUDY.md](docs/CASE-STUDY.md).

---

## The problem

The shop sells handwoven sarees — almost all **quantity 1, one of a kind** —
listed on both Shopify and Etsy. Stock was updated by hand, so after a sale the
item stayed purchasable on the other channel for hours. Two customers could buy
the same physical saree; one gets an apology and a refund.

A connector shrinks that window from hours to seconds. It does not eliminate the
risk — two checkouts inside the same few seconds still collide — and that
residual is accepted deliberately.

## The three decisions everything else follows from

**1. The connector owns the truth.** A local `stock` table is the master; both
channels are downstream copies. Not "Shopify is authoritative" — a third channel
later costs nothing this way.

**2. Absolute writes, never deltas.** Always "set A-4990 to 1", never "subtract
1". Absolute writes are idempotent, so a retry after a network timeout — when you
cannot tell whether the first attempt landed — is harmless. A double-applied
delta silently corrupts stock. This is the single most important idea here.

**3. One job at a time.** A single worker drains a SQLite-backed queue serially,
so two near-simultaneous sales cannot interleave. At one shop's volume this is
not a compromise, it is the correct design.

## The three flows

| Flow | Trigger | Mechanism |
|---|---|---|
| **A — Etsy sale** | polling, every 60s | Etsy publishes **no webhooks**; we ask for recent receipts |
| **B — Shopify sale** | `orders/create` webhook | HMAC-verified, arrives in ~2s |
| **C — Reconciliation** | every 15 min | reads both channels, reports disagreements |

Both sale flows funnel into one engine, `applySale(sku, qty, sourceChannel)`,
which decrements the master and enqueues an absolute write to every channel
**except the source** (writing back to the source risks a feedback loop).

Flow C is the safety net and matters most: it catches dropped webhooks, manual
edits in either admin, and bugs in this codebase.

---

## Current state

As of 2026-12-07, from `/health`:

| | |
|---|---|
| Mode | **Live** — writes enabled |
| Mapped SKUs | 25 of 25 Etsy listings (was 6 of 29 before catalogue cleanup) |
| Master seeded | 25 |
| Real sales processed | **1** (Etsy) |
| Queue | 2 jobs done, 0 pending, 0 failed, 0 dead letters |
| Uptime | ~52 days without a restart |
| Deployed | VPS behind Nginx Proxy Manager, `connector.anmious.cloud` |
| Resource use | 28 MiB RAM, 0.18% CPU, 1 MB database |
| Running cost | $0 — every API used is free at this volume |

## Repo map

| Path | Purpose |
|---|---|
| `src/index.ts` | Entrypoint: migrate, listen, start worker + poller + sweeper |
| `src/config.ts` | The only file reading `process.env`; both write gates live here |
| `src/server.ts` | Fastify app; preserves the **raw body** for HMAC |
| `src/db/schema.sql` | All six tables — the shape of the system |
| `src/channels/shopify.ts` / `etsy.ts` | Catalogue readers (pagination, backoff) |
| `src/channels/*-writer.ts` | Channel writers, behind both gates |
| `src/services/apply-sale.ts` | The shared engine both flows call |
| `src/services/queue.ts` | Durable serial queue + worker, retry, dead-letter |
| `src/services/etsy-poller.ts` | Flow A |
| `src/services/reconcile.ts` | Flow C |
| `src/routes/webhooks.ts` | Flow B receivers |
| `src/routes/dashboard.ts` | Password-protected ops dashboard + `/status` |

## Commands

```bash
npm run dev                      # run locally
npm run list:shopify             # read Shopify catalogue
npm run list:etsy                # read Etsy catalogue
npm run map:skus -- --dry-run    # join catalogues, report, write nothing
npm run seed:stock               # set the master from a channel
npm run reconcile                # one sweep by hand
npm run poll:etsy                # one Etsy poll by hand
npm run webhooks -- list         # Shopify webhook subscriptions
npm run webhook:test -- A-4990   # signed fake order — touches no channel
npm run write:test -- A-4990     # write the quantity a SKU already has (Etsy: add --channel etsy, --send to PUT)
npm run etsy:refresh -- --write  # new Etsy access token
npm run check:page               # dashboard's inline JS actually parses
```

## The two gates

Writes require **both**:

- `SYNC_ENABLED=true` — the kill switch. Only the literal string `"true"`.
- `ALLOWLIST_SKUS` — **empty means nothing may be written**, even when the kill
  switch is on. "Empty = allow everything" would turn a half-finished config
  into a live sync.

---

## Hard-won details (each of these cost real time)

**Etsy tokens expire in one hour.** A token in `.env` is useless to a deployed
connector; it refreshes itself from `ETSY_REFRESH_TOKEN`, and Etsy may rotate
that on each use, so whatever comes back must be stored.

**Etsy's error messages name the wrong culprit.** An expired token produces
`"Shared secret is required in x-api-key header"`, because Etsy discards the
Bearer token, falls back to app-level auth, then complains about *that*
credential.

**Etsy's token endpoint wants JSON**, not form-encoding — which is why Postman's
built-in OAuth helper cannot complete the flow.

**This Etsy app needs `keystring:shared_secret`** in `x-api-key`, not the bare
keystring.

**Scopes are fixed when a token is issued.** Adding one requires re-authorising,
not refreshing. Etsy also needs `shops_r`, which the original plan omitted.

**Etsy's update is a full-object PUT.** Anything omitted is *deleted* from a live
listing. Price comes back as `{amount, divisor}` and must be sent as a float.

**Etsy's PUT silently requires `readiness_state`.** Every offering's
`readiness_state_id` and the top-level `readiness_state_on_property` must be sent
back, though nothing about a quantity change suggests it.

**Shopify GraphQL returns HTTP 200 on failure**, with the problem in `errors`.

**Shopify inventory writes are compare-and-set.** `inventorySetQuantities` needs
`changeFromQuantity` — the value you believe is current — so the writer reads
first, and a retry must re-read rather than reuse a cached number. The mutation
also requires `@idempotent(key:)`; the queue passes its job id so a retry
returns the original result instead of applying twice.

**Register webhooks via the API, not the admin UI** — UI-created ones are signed
with a different secret and every delivery would fail verification.

**The first Etsy poll must not replay history.** A fresh database sees ~25 past
receipts as new; applying them would decrement stock for sales already reflected
in the seeded quantities. The first run records them as a baseline instead.

**`tsc` does not copy `schema.sql`**, and does not check the JavaScript inside
the dashboard's template literal — a template literal ate a regex's backslashes
and shipped a page whose script could not parse. `npm run check:page` guards it.

---

## What is proven, and what is not

Proven: signature verification, idempotency, the queue with retry and
dead-lettering, both write gates, the Etsy PUT rebuild, reconciliation (it found
two real mismatches), and **Flow A end to end** — a real Etsy sale was picked up
by the poller and its Shopify write completed with nothing failed or
dead-lettered.

Not proven: that Shopify can actually **deliver** a webhook to the VPS (DNS →
TLS → proxy → subscription). Flow B has only seen `webhook:test`'s synthetic
order, so the first real Shopify sale is still the first real test of it.

## Next steps

1. **Watch the first real Shopify sale** on the dashboard — or place a draft
   order on a throwaway product to prove Flow B without waiting for one
2. **Check `ALLOWLIST_SKUS` covers every mapped SKU.** A SKU missing from it is
   silently not synced, even with the kill switch on
3. **Alerting**, so a dead-letter row or a stalled loop finds you rather than
   the reverse
4. **Off-host database backup.** The deploy keeps five copies, but only at
   deploy time and on the same VPS; `events` and `sync_log` cannot be rebuilt
   from the channels
