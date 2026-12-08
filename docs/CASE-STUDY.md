# Keeping one physical item from selling twice

A Shopify–Etsy inventory connector for a shop selling one-of-a-kind apparel.

## The problem

During a peak sale season, an item sold on Etsy. Nobody updated Shopify. A
customer bought the same physical garment there a few hours later, and the shop
had to cancel her order after she had already paid.

That is the whole problem, and it does not get more complicated than that. The
shop sells one-of-a-kind apparel across two storefronts — its own Shopify site
and an Etsy shop — and each storefront keeps its own stock count. Every gap
between a sale on one platform and the manual update on the other is a window
in which the same garment can be sold twice.

Low-stock items were the ones that got hit, which is the part worth sitting
with. When you hold twelve of something, the two systems can be briefly out of
step and nobody notices. When you hold exactly one, there is no margin at all:
the first sale makes every other listing of that item wrong, immediately. A shop
built entirely on unique pieces is a shop where every item is permanently in
that state.

The cost is not the lost sale. It is an apology, a refund, and a customer who
does not come back.

## Why it is harder than "just sync them"

Three things make this less trivial than it sounds.

**Both platforms believe they own the number.** Shopify holds an inventory level
per location and treats it as authoritative. Etsy holds a quantity per listing
and treats it as authoritative. Neither has any concept of the other. There is
no shared identity for a garment across the two, so the connector has to hold
that mapping itself.

**Etsy has no webhooks.** Shopify will notify you when an order is placed. Etsy
will not, so sales there can only be discovered by polling. That sets a floor on
how fast the system can possibly react, and it means the two halves of the
system have fundamentally different shapes — one push, one pull.

**A stock of one leaves nothing to absorb error.** Most inventory systems
tolerate being briefly wrong because a count of forty can be off by one for a
minute without consequence. Here, every wrong number is a potential oversell,
and the recovery is cancelling on a customer who has already paid.

## The decision the rest follows from

The connector keeps its own record of true stock. Shopify and Etsy are both
downstream copies of it. Neither storefront is the source of truth; both are
destinations.

The obvious alternative was to make Shopify the source of truth, since it is the
shop's own site and already holds a proper inventory model. I rejected it. The
moment the shop adds a third channel — another marketplace, a pop-up, a
wholesale order — Shopify-as-truth means teaching Shopify about a system it has
no reason to know exists. With a record of its own in the middle, a third
channel is another downstream copy and costs nothing structural.

That one choice determines most of what follows: how writes are shaped, which
direction events flow, and what the system does when the two shops disagree.

## Three choices, and what I turned down

**Set an absolute quantity, never subtract one.** The intuitive write is
"decrement by one." It is also the one that corrupts stock. Any network call can
time out after the server has already applied it, so the client cannot tell a
failure from a success it did not hear about. Retry a subtraction and you may
have subtracted twice. Retry a write that sets the quantity to 0, and the second
attempt is a no-op. Making every write idempotent was what let the retry logic
stay simple everywhere else.

**Do not write back to the shop where the sale happened.** When Etsy reports a
sale, the connector updates Shopify — and leaves Etsy alone, because Etsy
already knows. Writing back risks a loop: a write that looks like a change,
which triggers a notification, which triggers a write. Cheap to prevent by rule,
expensive to debug once it is running.

**Do not subscribe to Shopify's inventory-change webhook.**
`INVENTORY_LEVELS_UPDATE` looks like exactly the event the connector wants, and
it is the same trap in another shape: the connector's own writes to Shopify
would fire it, and the system would be reacting to itself. Deferred rather than
rejected — it becomes useful once there is a reliable way to tell the
connector's own writes from a human's.

One option I did not evaluate at the time, and would now: bidirectional sync,
with each shop able to update the other directly. The design rules it out
implicitly, since a single owning record is the opposite of bidirectional, but I
should have written down why rather than arriving there by construction. The
short version is that bidirectional sync needs conflict resolution between two
systems that cannot see each other, and the owning record replaces that with a
direction.

## Four writes failed before one succeeded

The design was the easy part. Both platforms had opinions that no amount of
reading the documentation surfaced in advance.

None of these failures reached a customer. Each write path was first exercised
by setting a garment to the quantity it *already had* — a real API call with
real credentials, where the number does not move.

The first live write to Shopify failed because `ignoreCompareQuantity` does not
exist. The second failed because `changeFromQuantity` turns out to be required.
Two failures to learn one thing: Shopify's inventory write is a compare-and-set.
It will not let you assert a new quantity without stating what you believe the
current one to be. That is good design, and nothing in the field names
announces it.

The third failure taught something else. The mutation needs `@idempotent`,
because Shopify wants an idempotency key on an inventory write. That is the
argument I had already made to myself when choosing absolute quantities over
decrements, arriving from the other direction — the platform had independently
concluded that a write you may have to retry must be safe to retry.

The first real update to Etsy was rejected with "All offerings need readiness
state." The cause is more interesting than the message. Updating an Etsy listing
replaces the whole object — anything you omit is deleted, including
`readiness_state`, a field with no apparent relationship to a quantity change. A
connector that rebuilds the listing from the fields it thinks matter will
silently destroy the ones it never thought about. Every Etsy write now fetches
the live listing first, changes the quantity, and sends everything else back
exactly as it came. The owning record holds quantities and nothing else, so
there is no fuller copy to rebuild from.

## Other things worth knowing

**Etsy**

- No webhooks, so sales must be polled.
- Access tokens expire after an hour, and the refresh token can change each time
  it is used.
- An expired token returns an error blaming the shared secret, which sends you
  to the wrong place entirely.
- The token endpoint accepts JSON only.
- The `x-api-key` header wants `keystring:shared_secret`, not the keystring
  alone.
- Price arrives as `{amount, divisor}` and must be sent back as a float.
- Postman's built-in OAuth helper could not complete the flow. The scope list
  also has to include `shops_r`, which my original plan omitted.

**Shopify**

- GraphQL returns HTTP 200 even when the request failed, so status codes tell
  you nothing and the response body is the only source of truth.
- Webhooks created in the admin UI are signed with a different secret than
  API-created ones, so a connector verifying signatures will reject them.
- Inventory writes are compare-and-set and require an idempotency key, as above.

## What it deliberately does not do

**Reconciliation reports differences; it does not fix them.** A sweep every 15
minutes compares both shops against the owning record and flags anything that
disagrees. It would be easy to make it correct the drift automatically, and I
chose not to, because the right answer is a policy question I cannot answer
yet. If a human edited a quantity in Shopify by hand, does the owning record win
or does the edit? Both are defensible. I would rather watch real mismatches for
a while and find out which kind actually occurs than guess now and encode the
guess.

**Two near-simultaneous checkouts can still collide.** This is accepted, not
overlooked. For a Shopify sale the window is a few seconds; for an Etsy sale it
is up to a minute, because that is how often Etsy is polled. Closing it entirely
would mean holding a lock across two external platforms that have no shared
transaction, and the cost of that machinery is out of proportion to a window
that size. The connector closes the window that was actually hurting the shop —
the one measured in hours, between a sale and somebody remembering to update the
other site.

Naming this explicitly matters more than fixing it would. A system that claims
to make overselling impossible is lying; a system that says precisely which
window it closes and which it does not can be trusted on everything else it
says.

## Where it stands

The connector has been live since September. Before that it ran in shadow mode,
reading real sales and recording every write it would have made without making
any. Even live, a write needs two things: a kill switch turned on, and the item
on an allowlist — where an empty list permits nothing, so a half-finished
configuration does nothing rather than something.

The first real sale it handled was an Etsy sale written through to Shopify — the
same sequence that produced the cancelled order. This time it closed within a
minute instead of hours.

One half of that is better tested than the other. Almost all of the shop's sales
happen on Etsy, and with new stock on pause there have been no Shopify sales at
all since launch — so the Shopify → Etsy direction has never fired on a real
event. The code path exists, it has handled a signed test order end to end, and
the writer has been exercised by hand, but I would not call that direction
proven, and I would want to watch the first one closely.

## Known gaps

These are open, in roughly the order they would bite.

| Gap | Why it matters |
|---|---|
| Nothing alerts on a job that has failed for good | A connector that silently stops is worse than no connector, because the shop keeps trusting it |
| Shopify webhook delivery to the server has never fired on a real sale | There is no Shopify polling to fall back on. A Shopify sale would never reach Etsy at all, and the 15-minute check would report the mismatch without fixing it |
| Database backups are never written off the server | One lost disk takes the owning record with it — the one thing in the system that cannot be rebuilt from the platforms |
| Etsy sales take up to 60 seconds to be picked up | A floor set by polling. Acceptable against the hours-long window it replaced, but it is a floor |
| Manual edits are only caught by the 15-minute sweep, and only reported | Deliberate, as above. The sweep finds it within 15 minutes, but it stays wrong until a human acts on the report |

## What I would do differently

Alerting should have come first. There is a heartbeat, a `/health` report and a
dashboard — enough to see that the connector has stopped, provided somebody
thinks to look. What is missing is the part that reaches out: nothing tells me
when a job has failed for good. Monitoring you have to remember to check is not
monitoring, and for a system somebody else relies on, a quietly dead connector
is a worse failure than the problem it was built to solve.

I would also have written down the rejected alternatives as I went rather than
reconstructing them afterwards; the reasoning was real at the time, but a
decision whose reason you cannot recover is a decision you cannot revisit.
