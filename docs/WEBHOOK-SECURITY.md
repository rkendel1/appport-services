# Webhook security

Webhooks are consequential effects in both directions. The rule from
[AUTHORITY.md](./AUTHORITY.md) applies: **@appport/services executes effects.
It does not decide who is allowed to cause them.**

## Outbound delivery

```
emit (verified principal)  →  AuthBoundry: webhooks.emit
        ↓ durable delivery record carries the emitting principal and the emit decision id
attest the delivery principal against allow-evidence for that decision
deliver attempt            →  AuthBoundry: webhooks.deliver (every attempt)
        ↓ allowed
re-validate bound destination (DNS resolved, every address checked)
        ↓
resolve signing credential through AuthBoundry custody (authorizationRef = decision id)
        ↓
POST to the validated address only; redirects are not followed
        ↓
evidence
```

### Destination binding

- A destination is fixed when the endpoint is registered
  (`webhooks.register`), together with its `signingCredentialRef`. AuthBoundry
  sees both as resource attributes (`destination`, `credentialRef`).
- `emitWebhookEvent` rejects `url`, `destination`, `endpointId`,
  `endpointIds`, `signingCredentialRef`, and `credentialRef`. Callers choose
  an event, never a destination or a credential.
- Delivery uses only the stored endpoint URL and its bound credential
  reference.

### SSRF / private destination policy

`validateDestination` rejects the following:

- schemes other than `http` and `https`, and URLs that embed credentials
- the hostnames `localhost`, `*.localhost`, `*.internal`, `metadata`,
  `metadata.google.internal`, `metadata.goog`, and `instance-data`
- any destination whose **resolved** address is in one of these ranges:
  - loopback (`127/8`, `::1`)
  - private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`)
  - carrier-grade NAT (`100.64/10`, which covers the Alibaba metadata address)
  - link-local (`169.254/16`, which covers `169.254.169.254`; `fe80::/10`)
  - unspecified (`0.0.0.0/8`, `::`)
  - documentation and benchmarking ranges
  - multicast and reserved ranges
  - the host service of Azure virtual machines (`168.63.129.16`)
  - IPv4-mapped (`::ffff:0:0/96`) and NAT64 (`64:ff9b::/96`) IPv6 forms of
    any of the above
  - every other IPv6 form that carries or tunnels to an IPv4 address, whatever
    the address: IPv4-compatible (`::/96`), IPv4-translated
    (`::ffff:0:0:0/96`), 6to4 (`2002::/16`), Teredo (`2001::/32`) and
    local-use NAT64 (`64:ff9b:1::/48`)

Every resolved address must pass, not just the first. The hostname is
resolved again before **each** delivery attempt, and the connection is
pinned to the address that passed, so DNS rebinding cannot redirect a
delivery. This check does not rely on string matching alone.

`allowPrivateNetworks` exists only as a constructor option for trusted host
code (local development and tests). It cannot be set from `appport.toml` or
from any request.

### Redirects

Redirects are **disabled**. A `3xx` response is a terminal `PROVIDER_ERROR`
("redirects are not followed"), and the `Location` header is never
contacted. A delivery authorized for `https://customer.example.com` cannot
turn into a request to `http://127.0.0.1`.

### Failure handling

| Outcome | Delivery status |
| --- | --- |
| `DENIED` (no grant, revoked or cross-tenant credential, anonymous delivery) | `failed`; provider never called |
| `AUTHORITY_UNAVAILABLE` / `AUTHORIZATION_TIMEOUT` | `retrying`; no attempt consumed; provider never called |
| `INVALID_REQUEST` (destination now forbidden, endpoint has no credential ref) | `failed`; provider never called |
| `PROVIDER_ERROR` 5xx / 408 / 429 / network | `retrying` with backoff, until the retry limit is reached |
| `PROVIDER_ERROR` other 3xx and 4xx | `failed` |

## Inbound webhooks

The webhook is not the principal. The **integration** is.

```
Webhook
   ↓
resolve durable integration (id in the route; never from the payload)
   ↓
integration principal  integration:<provider>
   ↓
AuthBoundry: webhooks.receive
   ↓
resolve signing credential through AuthBoundry custody
   ↓
verify signature: AppPort's scheme (HMAC-SHA256 over "<timestamp>.<raw body>",
constant time), or the provider's registered verifier
   ↓
durable replay check (FeltDB)
   ↓
handler runs as the integration principal; every effect it causes → AuthBoundry
```

- Register a source with
  `webhooks.registerIntegration({ provider, signingCredentialRef }, principal)`
  (capability `webhooks.integrations.register`).
- Route handlers with `appport({ inbound: { stripe: handler } })` or
  `webhooks.registerInboundHandler('stripe', handler)`. The HTTP runtime
  accepts `POST /_appport/webhooks/inbound/:integrationId`.
- These required headers are verified together: `x-appport-event-id`,
  `x-appport-timestamp` (within ±5 minutes), and the signature over
  `<timestamp>.<rawBody>`: `x-appport-signature-v2` when present, else
  `x-appport-signature`. AppPort outbound deliveries carry `x-appport-signature-v2`
  and `x-appport-timestamp` alongside the payload-only `x-appport-signature`, so an
  AppPort application's delivery is accepted by another AppPort application's
  inbound endpoint without an intermediary.
- The payload cannot choose the principal, the tenant, or the credential.
  Fields such as `principal`, `actor`, `tenantId`, or
  `signingCredentialRef` in the body are plain data.

### Provider verifiers

A provider that signs in its own format (Stripe's `Stripe-Signature`, GitHub's
`X-Hub-Signature-256`, …) registers a verifier for its integrations:
`webhooks.registerInboundVerifier('stripe', verifier)` or
`appport({ inboundVerifiers: { stripe: verifier } })`. A verifier has the shape of
`@appport/core`'s `webhooks.verify` (`appport.provider/2`, RFC 0001 §8), so a
provider package's `webhooks` declaration is accepted as is:

```ts
verify(raw: Uint8Array, headers: Record<string, string> /* lower-case names */,
       secrets: readonly string[], now: Date)
  → { id, type, occurredAt, payload } | { refused: true, reason, message }
// reason: 'missing_header' | 'bad_signature' | 'stale_timestamp' | 'malformed'
```

- Providers without a verifier keep AppPort's scheme (the default).
- Everything around the verifier is unchanged: the integration principal,
  `webhooks.receive` authorization, the credential resolved through custody
  only inside the verify call, durable dedupe, claim/lease, poison and operator
  retry.
- The verifier is given the body bytes exactly as received (the HTTP runtime
  passes them through unparsed) and the host's clock. It enforces the provider's
  own signed-timestamp tolerance (Stripe's `t`); a provider that signs no
  timestamp (GitHub) relies on dedupe alone, as it does at the provider.
- Dedupe is on `<provider>:<event id>` (e.g. `stripe:evt_123`,
  `github:<X-GitHub-Delivery>`); that is the `eventId` listed and released by the
  routes below. Handlers also receive `providerEventId` and `type`.
- A refusal is mapped to the error AppPort's scheme raises for the same cause
  (`bad_signature` → `DENIED`/`invalid_signature`, `stale_timestamp` →
  `DENIED`/`stale_timestamp`, `missing_header`/`malformed` → `INVALID_REQUEST`) and
  recorded the same way: `webhooks.receive` evidence and a
  `webhook.inbound.rejected` audit event. Nothing is stored for a refused delivery.
- **Rotation without downtime.** A signing credential may hold several secrets:
  a string array or `{ signingSecrets: [next, current] }`. Any of them verifies a
  delivery, under a provider verifier or AppPort's scheme. Store both while the
  provider rolls its secret, then the new one alone. Switching the integration to
  another credential reference (`rotate` below) remains an immediate cut-over.

### Durable replay protection

Events are stored in the FeltDB collection `inbound_webhook_events`, keyed by
`sha256(integrationId:eventId)` (`eventId` is `<provider>:<id>` under a provider verifier). Receiving and processing are distinct, and
each step is a compare-and-set on that record, so nothing outside FeltDB (no
second queue or broker) is involved:

| State | Meaning | A delivery of the same event |
|---|---|---|
| `processing` | an attempt holds it until `leaseUntil` | refused as `in_progress` (`PROVIDER_ERROR`, a 5xx: the sender retries) |
| `failed` | the last attempt's handler threw; `failures` keeps the last 10 reasons | runs the handler again |
| `processed` | a handler completed, recorded only after it did | `DENIED` (`replayed`) |
| `dead` | `inboundMaxAttempts` attempts failed (default 5) | `DENIED` (`poisoned`), audited as `webhook.inbound.poisoned` |

- A process that stops mid-handler leaves `processing`; once its lease
  (`inboundLeaseMs`, default 60 s) expires, the next delivery is a new attempt.
- A body that is not JSON is refused before anything is recorded.
- Handlers must be idempotent: an attempt that ran its effects and then lost
  its lease may run again.
- Records written before this lifecycle (no `state`) count as processed.
- A dead event stays visible (`webhooks.integrations.read`,
  `GET /_appport/webhooks/integrations/:id/events?state=dead`) until an operator
  releases it (`webhooks.inbound.retry`); the sender's next delivery runs it.

### Managing inbound integrations

| Route | Capability |
|---|---|
| `GET /_appport/webhooks/integrations` | `webhooks.integrations.read` |
| `POST /_appport/webhooks/integrations` `{ provider, signingCredentialRef }` | `webhooks.integrations.register` |
| `POST /_appport/webhooks/integrations/:id/rotate` `{ signingCredentialRef }` | `webhooks.integrations.rotate` |
| `DELETE /_appport/webhooks/integrations/:id` | `webhooks.integrations.remove` |
| `GET /_appport/webhooks/integrations/:id/events[?state=]` | `webhooks.integrations.read` |
| `POST /_appport/webhooks/integrations/:id/events/:eventId/retry` | `webhooks.inbound.retry` |

Integrations are tenant- and application-scoped (another tenant's is not
found). Only credential references are returned, never secrets. Rotation makes
only the new credential's signatures valid; a disabled integration refuses
every delivery.
