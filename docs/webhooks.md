# Webhooks

signoff can tell other systems when something happens: a chat channel, a ticket tracker, a deploy job. It sends an HTTP POST with a JSON body to every URL in the config file.

## Set it up

Add a URL and a shared secret to `signoff.config.json`:

```json
{
  "webhooks": [{ "url": "https://example.com/hooks/signoff", "secret": "a long random string" }]
}
```

Any running `signoff serve` or `signoff review` process delivers events. `signoff deliver` runs a worker on its own, and `signoff deliver --once` sends what is due and exits.

## The events

| Type | When |
|---|---|
| `proposal.created` | someone proposed a change |
| `proposal.approved` | a reviewer approved it and a new version went live |
| `proposal.rejected` | a reviewer rejected it |
| `proposal.conflict` | a reviewer tried to approve it, but the document had moved on |

A request looks like this:

```
POST /hooks/signoff
Content-Type: application/json
X-Signoff-Event: proposal.approved
X-Signoff-Event-Id: evt_6f1c1a52-0c0e-4a8e-9d5c-0d5c7f1a2b3c
X-Signoff-Signature: t=1781258400,v1=5f2b...e91a

{"id":"evt_6f1c...","type":"proposal.approved","created_at":"2026-06-12T10:00:00.000Z",
 "data":{"proposal_id":12,"document_id":"handbook","base_version":3,"author":"drafting-agent",
         "reviewer":"maya","published_version":4,"comment":"ok"}}
```

## How delivery works, and why

**1. The event is written in the same transaction as the change (the outbox).**
When a proposal is approved, three things are saved together: the new version, the audit row, and a row in the `events` table with one `deliveries` row per URL. Either all of them are saved or none.

Why: the simple way is "save the change, then send the HTTP request". If the process dies between the two, the change happened and nobody was told. With an outbox the event is on disk before anything is sent, so a crash only delays it.

**2. A worker sends what is due.**
It takes one delivery, marks it as held for 30 seconds (a lease), sends it, and records the result.

Why the lease: several signoff processes can share one database. The lease stops two of them from sending the same delivery at the same moment. If a worker dies while holding one, the lease runs out and another worker takes it.

**3. A failure is retried with a growing wait.**
Anything other than a 2xx answer within 5 seconds counts as a failure. The waits are 1 s, 2 s, 4 s, 8 s, 16 s (doubling, capped at 60 s). After 6 tries the delivery is marked `failed` and left in the table with the last error.

Why the growing wait: a receiver that is down is not helped by a flood of retries. Why give up: a URL that is gone for good should not be retried forever.

**4. Delivery is "at least once", so every event has an id.**
The receiver can get the same event twice. Example: it handled the request, but its answer was lost, so signoff sends it again. Both requests carry the same `X-Signoff-Event-Id` and the same body.

What the receiver does: remember the ids it has handled, and skip one it has seen. "Exactly once" delivery over a network is not possible. "At least once, plus an id to dedupe on" gives the same result.

**5. Every request is signed.**
`X-Signoff-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is HMAC-SHA256 over `<t>.<raw body>` with the shared secret.

- Why sign: the URL is public. Without a signature anyone who finds it can post fake "approved" events.
- Why HMAC: both sides know the secret, nobody else does, and a valid signature cannot be made without it.
- Why the timestamp is inside the signature: so an attacker who records one real request cannot send it again next week. The receiver rejects a timestamp older than 5 minutes, and the attacker cannot change the timestamp without breaking the signature.
- Why the raw body: the signature covers bytes. If the receiver parses the JSON and prints it again, spacing or key order can change and the signature no longer matches.
- Why a constant-time compare: a normal string compare stops at the first wrong character, and the time it takes leaks how much of a guess was right.

## Verify on the receiving side

`verifySignature` is in [`src/webhooks.ts`](../src/webhooks.ts). It needs only `node:crypto`, so it can be copied into a receiver as it is.

```ts
const check = verifySignature({
  secret: process.env.SIGNOFF_WEBHOOK_SECRET,
  header: req.headers['x-signoff-signature'],
  body: rawBody, // the exact bytes, as a string, before JSON.parse
});
if (!check.ok) return res.writeHead(401).end(check.reason);
```

[`examples/webhook-receiver.ts`](../examples/webhook-receiver.ts) is a complete receiver in about 50 lines: verify, dedupe on the event id, answer 204.

## What the tests cover

`tests/webhooks.test.ts`:

- a signature verifies, and a changed body, changed timestamp, wrong secret or broken header is rejected;
- a valid signature older than the tolerance is rejected;
- one event per state change, none for a refused call;
- an event committed by a process that then stops is delivered by the next process (a real file, opened twice);
- a failing receiver is retried after 1 s, 2 s and 4 s, and every retry has the same event id and body;
- the delivery is marked failed after the configured number of tries;
- a delivery held by a dead worker is picked up when the lease runs out;
- real HTTP against the example receiver, which handles a re-sent event only once.

The simulation (`pnpm simulate`) also sends every event to a receiver that fails about one request in ten on purpose, and checks that every event still arrives.

## Limits

- Events for one URL can arrive out of order when one is retried. Use `created_at`, or the version numbers in `data`, to order them.
- There is one secret per URL and no rotation. Rotation needs a period where two signatures are sent.
- A failed delivery stays failed. There is no command to requeue it yet (one SQL update does it).
- The retry numbers above are defaults in `src/webhooks.ts`. I picked them. They are not tuned against a real receiver.
