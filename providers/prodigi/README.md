# @appport/prodigi

Prodigi's Print API v4.0 as an AppPort provider (`appport.provider/2`, RFC 0001): product print areas, quotes,
idempotent orders with tracking, and cancellation. The API key stays in the host's custody (FeltKit's credential
store, or any AppPort host): this package reaches Prodigi only through `context.connection.fetch`, which attaches
`X-API-Key`.

It is the Prodigi *adapter* only. Catalogs, retail prices, artwork preparation, payment and the order lifecycle belong
to the application or to a provider-independent layer (for FeltKit apps, `@feltdb/commerce`).

## Use from a FeltKit application

```ts
providers: {
  prodigi: {
    module: "@appport/prodigi",
    config: { environment: "sandbox" },            // or "live"; a key works only in its own environment
    connection: { owner: "application", strategy: "apiKey", credential: "prodigi-key", origins: ["https://api.sandbox.prodigi.com"] },
  },
},
roles: { /* grant prodigi.products.read, prodigi.quotes.read, prodigi.orders.read, prodigi.orders.write */ },
```

```bash
feltkit credential set prodigi-key        # production: FELTKIT_CREDENTIAL_PRODIGI_KEY
```

Server code calls `ctx.integrations.invoke("prodigi.orders.create", input, { idempotencyKey })`.

**Caution: who may call.** A host runs a provider capability as its caller and publishes it on its capability
surfaces (FeltKit: `/appport`, MCP, `client.invoke`). Grant `prodigi.*` only to operator and service principals (a
schedule or an application agent), never to customers: a customer who holds `prodigi.orders.write` can order through
Prodigi without paying. A customer-facing function that must quote or order on the spot cannot do so through the host
today without that grant (FeltKit has no "with the application's authority" invocation yet).

## Interim: `localInvoker` (server-side, not published)

For that case the server can host the provider privately:

```ts
import { localInvoker } from "@appport/prodigi";
const invoke = await localInvoker({ apiKey: env.PRODIGI_API_KEY, fetch, config: { environment: "sandbox" }, applicationId: "color-anything" });
await invoke("prodigi.orders.create", input, { idempotencyKey: orderId });
```

The capabilities run as an internal service principal and are reachable from nowhere else; the key comes from the
server's secrets (not the host's custody, the trade-off of this interim path); nothing is recorded but an optional
`onCall({ capability, outcome })`. Replace it with `ctx.integrations.invoke` when the host can invoke with the
application's authority; the input and output are the same.

## Capabilities

| Capability | Effect | Notes |
|---|---|---|
| `prodigi.products.get` | observation | Dimensions (inches), attributes; with `attributes`, the matching variants' print areas in pixels (labs merged, most demanding area) and destinations. Null for an unknown SKU. An attribute with a choice must be chosen, or `match` is null. |
| `prodigi.quotes.create` | observation | One quote per shipping method. Money kept as Prodigi's decimal string and converted exactly to minor units. `totalCost` is authoritative. |
| `prodigi.orders.create` | consequential | Idempotency key required; sent as Prodigi's body `idempotencyKey`, so a repeat answers `alreadyexists` with the first order. Unknown outcome verified by `prodigi.orders.find` on `merchantReference`. |
| `prodigi.orders.get` | observation | Stage, details, `progress` (received, in_production, shipped, complete, cancelled, problem), shipments with carrier and tracking, charges. Null when absent. |
| `prodigi.orders.find` | observation | Exact `merchantReference` match only. |
| `prodigi.orders.cancel` | consequential | `cancelled`, then `notcancellable` (ActionNotAvailable). Verified by `prodigi.orders.get` stage `Cancelled`. |

Errors are `ProviderError`s: a validation failure is `failed` with Prodigi's `failures`; a 5xx, timeout or lost
answer on a consequential call is `unknown` (never retried by the package; settle by verification).

Customer details (the recipient) are sent to Prodigi as order data but never into the host's call record: the
recorded detail is the method, path, merchant reference and item count.

## Evidence

| What | Where | Result |
|---|---|---|
| Conformance (RFC 0001 §14: schemas, declarations, effect order, raw credential) | `test/conformance.test.ts` | pass |
| Behaviour against the simulator (idempotency at host and Prodigi level, lost answer → unknown → found by reference, 5xx, unreachable, lifecycle to shipped with tracking, cancel twice, wrong key, no key or recipient in records) | `test/behavior.test.ts`, `test/unit.test.ts` | 20 pass (incl. `localInvoker`) |
| Real Prodigi sandbox through the AppPort host path: product, quote, create `ord_1221661`, create again from a second host → `alreadyexists`, find, get, cancel → `Cancelled`, cancel again → `notcancellable`, unknown order → null | `test/sandbox.test.ts` (`npm run test:sandbox`, 2026-12-14) | pass; the order was cancelled |

Found while building it: hosts (FeltKit, `@appport/core`) default an API key strategy without a `scheme` to
`Bearer`; Prodigi wants the bare key, so the strategy sets `scheme: ""`. The simulator refuses a `Bearer` key as
Prodigi does, so the tests would catch a regression.

Not verified: live environment (needs a live key and a billing method on the Prodigi account), real tracking data
(the sandbox never ships), status callbacks (Prodigi's callbacks are unsigned; poll `orders.get`).

## Testing

```bash
npm test                                   # build + simulator tests; the sandbox test is skipped
PRODIGI_SANDBOX=1 PRODIGI_API_KEY=… npm run test:sandbox
```

`@appport/prodigi/testing` exports `ProdigiSimulator` (in-memory, with faults and `advance(id, step)`),
`createProdigiHarness` and `simulatorConnection`.
