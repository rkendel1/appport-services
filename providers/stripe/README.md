# @appport/stripe

Stripe as an AppPort provider package (`appport.provider/2`, [RFC 0001](../../docs/rfcs/0001-provider-service-contract.md)).
A host (FeltKit) installs it, keeps the Stripe key in its own custody, and runs every operation through one registry,
one authorization path and one call record. The package never sees the key: every request goes through
`context.connection.fetch`, which the host performs with `Authorization: Bearer <key>` attached.

> Requires `@appport/core` ≥ 1.14.0 and, for the conformance tests, `@appport/testing` ≥ 1.7.0 (RFC 0001 phase 2,
> rkendel1/appport#303). See "Development" for how a clean checkout gets them before they are published.

```ts
import stripe from "@appport/stripe";                 // the provider definition (also `import { stripe }`)
feltkit({ providers: { stripe: { module: "@appport/stripe" } } });
```

## Connection and environments

- `connections`: `owners: ["application"]`, one `apiKey` strategy (`Authorization: Bearer`, prefix `/^(sk|rk)_(test|live)_/`).
- `environments`: `test` and `live`. `sk_test_`/`rk_test_` are test, `sk_live_`/`rk_live_` are live; anything else is
  unknown (`null`). SaaSKit treated `rk_live_` as test mode; this does not.
- `configuration`: `apiBase` (default `https://api.stripe.com`; https, or http on loopback for a simulator),
  `stripeVersion` (default `2024-06-20`, SaaSKit's pin), `timeoutMs` (default 15000).

## Operations

Capability names cannot contain `_`, so Stripe's `payment_intents` / `payment_methods` are `paymentintents` /
`paymentmethods`. Inputs use Stripe's own parameter names.

| Capability | Effect | Idempotency | Verification of an unknown outcome |
|---|---|---|---|
| `stripe.customers.create` | consequential | required, `Idempotency-Key` | `stripe.customers.search` by the `reference` metadata: a match exists |
| `stripe.checkout.sessions.create` | consequential | required, `Idempotency-Key` | `stripe.checkout.sessions.list` for the customer, filtered by `reference` |
| `stripe.paymentintents.create` (charge) | consequential | required, `Idempotency-Key` | `stripe.paymentintents.search` by `reference` with `status:'succeeded'` |
| `stripe.refunds.create` | consequential | required, `Idempotency-Key` | `stripe.refunds.list` for the payment intent, filtered by `reference` |
| `stripe.subscriptions.create` | consequential | required, `Idempotency-Key` | `stripe.subscriptions.search` by `reference` |
| `stripe.subscriptions.cancel` | consequential | required (host only: Stripe ignores keys on `DELETE`) | `stripe.subscriptions.retrieve`: `status` is `canceled` |
| `stripe.customers.retrieve` | observation | – | null when missing or deleted |
| `stripe.customers.search` | observation | – | |
| `stripe.checkout.sessions.retrieve` / `.list` | observation | – | |
| `stripe.paymentintents.retrieve` / `.search` | observation | – | |
| `stripe.paymentmethods.retrieve` | observation | – | null on 404 |
| `stripe.refunds.list` | observation | – | |
| `stripe.subscriptions.retrieve` / `.search` | observation | – | |
| `stripe.events.list` / `.retrieve` | observation | – | |

Verifications are declared as AppPort state verifications (`integration.verify`), which a host runs through the same
connection. Every consequential create takes a `reference: { key, value }`: a metadata key and value that identify
this effect. It must agree with `metadata[key]` when the caller sends it, and is appended when it does not. Stripe
Search is eventually consistent (up to about a minute), so a host verifies after that.

Every consequential handler calls `effect.begin()` immediately before its request. Errors are `ProviderError`s:

| Stripe answer | code | outcome | retryable |
|---|---|---|---|
| 402 (decline) | `stripe.CARD_DECLINED` (`stripe.<code>`) | failed | no |
| 429 | `RATE_LIMITED` (`retryAfterMs` from `Retry-After`) | failed | yes |
| 409 | `CONFLICT` | unknown (consequential) | yes |
| 5xx | `INTERNAL_ERROR` | unknown (consequential) | yes |
| 400 `idempotency_error` | `stripe.IDEMPOTENCY_ERROR` | failed | no |
| other 4xx | `INVALID_REQUEST` / `UNAUTHORIZED` / `FORBIDDEN` / `NOT_FOUND` | failed | no |
| network error or timeout after `begin()` | `INTERNAL_ERROR` / `TIMEOUT` | unknown | yes |

`Stripe-Should-Retry` overrides `retryable`. Observations never report `unknown`.

## Keeping SaaSKit's wire behavior

The request body is built from the caller's input in SaaSKit's key order and encoded with SaaSKit's `formEncode`, so
SaaSKit's requests are byte-identical (tested). Idempotency keys are the caller's (`customer:<account>`,
`charge:<invoice>:<attempt>`, `refund:<refund>`); metadata keys are the caller's (`accountId`, `invoiceId`,
`checkoutId`, `refundId`); `Stripe-Version` defaults to `2024-06-20`.

## Webhooks

```ts
import { parseWebhook } from "@appport/stripe";
const result = parseWebhook(rawBody, headers, [currentSecret, previousSecret], { environment: "test" });
if (result.accepted) handle(result.normalized, result.dedupeKey); else refuse(result.reason);
```

- `verify`: `Stripe-Signature` HMAC-SHA256 over the raw bytes, any of several secrets (rotation), several `v1`
  entries, constant-time comparison; refuses `missing_header`, `malformed`, `bad_signature`, and `stale_timestamp`
  for a delivery signed more than 300 s ago **or** more than 300 s in the future (both configurable).
- `normalize`: `stripe.checkout.completed`, `stripe.payment.succeeded`, `stripe.payment.failed`,
  `stripe.refund.succeeded`, `stripe.refund.failed` (including Stripe's `refund.failed` event, which SaaSKit
  ignored), `stripe.payment_method.updated`, and `stripe.ignored` for everything else; each with a declared schema.
  Metadata keys default to SaaSKit's and are configurable (`metadataKeys`).
- `parseWebhook` refuses an event whose `livemode` disagrees with the connection's environment
  (`environment_mismatch`), and gives `dedupeKey` = `stripe:<event id>`.

## Typed facade (experimental)

```ts
import { stripe } from "@appport/stripe/client";      // or { stripeClient } from "@appport/stripe"
await stripe(ctx).refunds.create({ payment_intent, amount, reference: { key: "refundId", value: id } }, { idempotencyKey: `refund:${id}` });
// = ctx.integrations.invoke("stripe.refunds.create", input, { idempotencyKey })
```

Experimental until the FeltKit host (RFC 0001 phase 3) lands.

## `@appport/stripe/testing`

Never imported by the main entry. `StripeSimulator` (in-process `fetch`, or HTTP with a hosted checkout page; Stripe's
idempotency including `idempotency_error` on key reuse with other parameters; `livemode` objects and events with
cross-mode isolation; fault injection), `TEST_CARDS`, `signStripePayload`, `completeCheckout`, `simulatorConnection`,
and `createStripeHarness` (an in-process host).

## Public API

This is the whole public surface; everything else is internal. `test/surface.test.ts` fails if an entry point exports
anything not listed here (or stops exporting something listed).

### `@appport/stripe`
- values: `default`, `stripe`, `stripeClient`, `parseWebhook`, `normalizeStripeEvent`, `detectStripeEnvironment`
- types: `StripeConfiguration`, `StripeEnvironment`, `MetadataKeys`, `NormalizeOptions`, `ParsedWebhook`, `ParseWebhookOptions`, `StripeEventName`, `StripeNormalizedData`, `StripeNormalizedEvent`, `VerifyOptions`, `StripeClient`, `IntegrationInvoker`, `EffectOptions`, `ReadOptions`, `StripeCheckoutSession`, `StripeCustomer`, `StripeEvent`, `StripeList`, `StripePaymentIntent`, `StripePaymentMethod`, `StripeRefund`, `StripeSubscription`, `CustomersCreateInput`, `CustomersSearchInput`, `CheckoutSessionsCreateInput`, `CheckoutSessionsListInput`, `PaymentIntentsCreateInput`, `PaymentIntentsSearchInput`, `RefundsCreateInput`, `RefundsListInput`, `SubscriptionsCreateInput`, `SubscriptionsCancelInput`, `SubscriptionsSearchInput`, `EventsListInput`

The definition carries the rest: `stripe.capabilities`, `stripe.webhooks` (`verify`, `normalize`, `events`),
`stripe.environments`, `stripe.connections`, `stripe.configuration`.

### `@appport/stripe/client`
- values: `stripe`
- types: `StripeClient`, `IntegrationInvoker`, `EffectOptions`, `ReadOptions`

### `@appport/stripe/testing`
- values: `StripeSimulator`, `TEST_CARDS`, `signStripePayload`, `completeCheckout`, `simulatorConnection`, `createStripeHarness`, `StripeCallError`
- types: `Deliver`, `SimulatorFault`, `SimulatorOptions`, `SimulatorRequest`, `StripeHarness`

## Credentials

The package never holds a key: the host attaches it in `connection.fetch`. An operation input containing anything
shaped like a Stripe key or webhook secret is refused (`INVALID_INPUT`, `CREDENTIAL_IN_INPUT`) before anything is
recorded or sent; error messages (Stripe's 401 echoes part of the key) and outputs are redacted. The production code
reads no environment variables. `test/credentials.test.ts` checks inputs, outputs, errors, logs, the host's call
record, process arguments and the packed tarball.

## Development

A clean checkout needs nothing outside this directory:

```sh
cd providers/stripe
npm ci        # @appport/core 1.14.0, @appport/server 1.5.1 and @appport/testing 1.7.0 come from vendor/*.tgz
npm test      # unit, surface, credentials, conformance, simulator behavior
```

**Unpublished dependencies (temporary, one mechanism):** `package.json` declares ordinary semver ranges, and the
committed `package-lock.json` resolves the three not-yet-published `@appport` packages to the tarballs in `vendor/`
(built from rkendel1/appport#303). Everything else comes from npm. Once they are on npm: delete `vendor/` and
`package-lock.json`, run `npm install`, and commit the new lockfile. The published package never contains `vendor/`.

**Real Stripe test mode (opt-in):**

```sh
APPPORT_STRIPE_TEST_MODE=1 npm run test:stripe                                    # in the "AppPort provider sandbox" environment
APPPORT_STRIPE_TEST_MODE=1 STRIPE_TEST_SECRET_KEY=sk_test_… npm run test:stripe   # elsewhere, with your own test key
```

It runs in the dedicated environment "AppPort provider sandbox", whose proxy injects the Stripe test key for
api.stripe.com: the process holds no key and sends `sk_test_placeholder`. It refuses, before any request: a
`STRIPE_TEST_SECRET_KEY` that is not a test-mode key (even without the flag, and when the file is imported directly),
and any `sk_live_`/`rk_live_` value in the environment when selected. Per request it sends only to api.stripe.com and
only a test-mode key, and it stops for good at the first `livemode: true` answer (a live key injected upstream). It
never prints the key, deletes the customers it creates and archives its product and price.
