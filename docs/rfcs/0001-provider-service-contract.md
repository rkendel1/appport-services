# RFC 0001: Provider Service Contract

**Status:** proposed (2026-12-06). **Owner decision (2026-12-06):** the contract lives in AppPort packages; FeltKit is
the host that implements connections, OAuth and call records. AppPort Services adds the shared pieces that are not
host-specific (provider webhook verification, management UI contribution, evidence projection).

**Goal:** every external service is an independently installable package (`@appport/stripe`, `@appport/github`, …)
that a FeltKit application installs and uses without writing OAuth, credential storage, token refresh,
authorization, provider HTTP plumbing, webhook verification or management UI. The same operations reach application
code, AppPort clients, MCP and EVE through one registry and one authorization path.

**Status labels:** *Implemented* / *Tested* / *Partial* / *Designed* (this RFC) / *Missing*. Evidence is file:line
at the commits named in §1.

---

## 1. Baseline (repository evidence, 2026-12-06)

| Repository | Commit | What it gives this initiative |
|---|---|---|
| rkendel1/appport (`@appport/core` 1.13.0) | `4c72d3a` | **`defineProvider`** (`packages/core/src/providers.ts`): a packaged, code-based provider with capabilities, configuration, credentials, health, channels, and an external-effect model (`effect.begin()`, `started → succeeded / failed / unknown`, unknown never retried, settlement by `verify` or a person). *Implemented, Tested.* **Gap:** credentials are resolved once at `start` (`ProviderStartContext.credential(id)`); there are no connections, no per-person credentials, no OAuth. |
| rkendel1/feltkit (`@feltdb/feltkit` 0.6.0) | `5f64802` | Two provider models. **(1) `app.integration`** (`packages/sdk/src/app.ts:1688`, `runtime/integrations.ts`): declarative HTTP; per-person OAuth connections (PKCE, single-flight renewal with a version check, RFC 7009 revocation: `runtime/oauth-credentials.ts`); AuthBoundry on-behalf decision per call (`integrations.ts:264-288`); call record with idempotency and verify (`integrations.ts:301-474`). *Tested* (43 tests). **(2) `feltkit({ providers })`** (`runtime/providers.ts`): loads an `@appport/core` provider from a package; application credentials only; `onBehalfOf` refused (`runtime.ts:1001`); separate call record `_feltkit_provider_calls`. *Tested* (16 tests). One capability registry feeds `/appport`, MCP (`server/mcp.ts:210`) and `ctx.integrations.invoke` (`runtime.ts:728-739, 999-1019`). |
| rkendel1/appport-services (`@appport/services` 0.23.0) | `0b71332` | Gateway (principal → tenant → AuthBoundry → single-use context, `authority/gateway.ts`), credentials by reference with host custody (`authority/credentials.ts`, `secrets/protocol.ts`), effect evidence (`authority/evidence.ts`), durable webhooks (inbound in AppPort's own signature format only, `webhooks/service.ts:532-562`), extensions (capabilities, routes, pages: `extensions/extension.ts`), management pages (`runtime/ui.ts`). `ConnectorService` is one base URL plus one app-wide credential, no providers or connections (`connectors/service.ts`). *Tested* (468 + 15 browser). |
| rkendel1/github-integration (`@appport/github` 1.0.2) | `d51dcd1` | 15 GitHub operations over Octokit; webhook HMAC (`X-Hub-Signature-256`) with dedupe. **Its own** FeltDB, AuthBoundry client, evidence collections and manifest with generic schemas; bearer-token auth only (no GitHub App, no OAuth, no per-person); dependencies far behind (sdk 1.1.22, services 0.4.6, feltdb 0.11.9). *Tested* (38 pass, 1 skipped live). |
| rkendel1/saaskit | `8ead17d` | Stripe provider code in four files (`components/stripe/{stripe,provider,simulator}.ts`, `components/payments.ts`), simulator-only tests (33/33). Extraction boundary in §13. |

**The problem this RFC solves:** five overlapping provider implementations (FeltKit `app.integration`, FeltKit
`providers`, AppPort `ConnectorService`, `@appport/github`'s own stack, AppPort intelligence providers), and none of
them is simultaneously packaged, connection-aware and per-person.

**The decision:** one model. The packaged `defineProvider` contract is extended with **connections**; FeltKit
implements the host side using its tested OAuth, custody, AuthBoundry and call-record code; `app.integration`
becomes a provider defined inline (same host path), not a second model. `ConnectorService` stays for raw
application-defined HTTP but is not a provider mechanism; `@appport/github` is rebuilt on the contract.

---

## 2. Concepts (kept distinct)

| Concept | Meaning | Owner |
|---|---|---|
| **Provider** | A package version that offers operations against one external service | The package |
| **Connection** | Access to one external account: an application-wide credential, or one person's OAuth grant | Host custody (FeltKit vault) |
| **Grant** | Permission for a consumer (a person, an application, EVE acting for a person) to use a connection | AuthBoundry, via the host |
| **Capability** | An operation the consumer may invoke | AppPort registry |
| **Execution** | One authorized invocation, with a call record | Host (FeltKit call record) |
| **Evidence** | What was decided, what was sent, what the provider returned, and how an unknown outcome was settled | Host call record + AppPort Services evidence |

**Invariant (tested in §14):** making a connection grants nothing. Every execution is decided for the consumer, at
call time; an organizational connection never becomes ambient authority for EVE or any other consumer.

---

## 3. Provider package identity and metadata

A provider package's default export is a `ProviderDefinition` (`@appport/core`), extended by this RFC:

```ts
export default defineProvider({
  id: "stripe",                       // stable; capability names are `${id}.${operation}`
  version: "1.0.0",                   // the package version
  contract: "appport.provider/2",     // this RFC (v1 = today's defineProvider without connections)
  display: { name: "Stripe", icon: "stripe.svg", docs: "https://…", category: "payments" },
  configuration,                      // non-secret settings (schema), as today
  connections,                        // §4: how an account is connected; replaces start-time credentials
  capabilities,                       // §6: typed operations
  webhooks,                           // §8: optional
  start,                              // as today: provider-wide runtime (no secrets)
});
```

*Designed.* `contract` lets hosts refuse a definition they do not understand (§12).

---

## 4. Connections and credential lifecycle

```ts
connections: {
  owners: ["application"] | ["person"] | ["application", "person"],
  strategies: [ apiKey | oauth2 | githubApp ],   // one or more; the host offers the ones it supports
}
```

- **apiKey:** `{ kind: "apiKey", header?: string, scheme?: "Bearer" | string, prefix?: RegExp, label }`. The value goes
  to host custody (FeltKit `credential.store` → vault); the provider never stores it.
- **oauth2:** `{ kind: "oauth2", authorizeUrl, tokenUrl, revokeUrl?, scopes, pkce: true, clientAuthentication }`. The
  host runs connect, callback, renewal, rotation and revocation with FeltKit's existing implementation
  (`runtime/oauth-credentials.ts`). The OAuth client id/secret are the **application's** configuration.
- **githubApp** (provider-specific strategy, declared by the provider, minted by provider code): the host stores the
  app private key; the provider mints short-lived installation tokens per call (§6.3). Strategies are an open set,
  so provider differences are not erased.

**Lifecycle (host):** `connect → active → (renewing) → active | reconnect_required → disconnected`, with
`revoked` after provider revocation. Health is reported per connection (§11).

**Credential access at call time (the key change):** a capability handler receives
`context.connection`, an object the host gives for **this call only**:

```ts
context.connection.id            // which connection the decision selected
context.connection.owner         // "application" | { person: id }
context.connection.fetch(req)    // host-performed HTTP with the credential attached (preferred)
context.connection.secret()      // the raw value, only for strategies that must sign locally (e.g. githubApp, webhook HMAC)
```

`fetch` is the default: the credential never enters provider memory, and the host applies its egress policy
(destination check pinned to the validated address, as AppPort Services' `authority/outbound.ts:38-91` does). A
provider declares `rawCredential: true` per strategy to be allowed `secret()`; the host records that it was used.

*Designed;* replaces `ProviderStartContext.credential(id)` for connection-backed providers (that call stays for
provider-wide settings such as a signing key with no connection).

---

## 5. Authentication strategies

Covered in §4. Rules:
1. A strategy is data the host can render and run; provider code runs only where a strategy requires it (token
   minting, request signing).
2. No secret in client bundles: connect flows run on the host; the browser sees only the authorize redirect.
3. Live/test separation is provider-declared (`environments: ["test", "live"]`, with a `detect(credential)` hook).
   Stripe: `sk_test_`/`rk_test_` = test, `sk_live_`/`rk_live_` = live (fixes SaaSKit's `rk_live_` defect).

---

## 6. Typed operations

```ts
capabilities: {
  "customers.create": providerCapability({
    description: "Create a customer.",
    input: schema, output: schema,               // real schemas (AppPort @appport/schema); never generic records
    effect: "consequential" | "observation",
    idempotency: { required: true, header: "Idempotency-Key" } | { required: false },
    authority: "stripe.customers.write",         // the permission AuthBoundry decides on behalf of a person
    verify: { capability: "customers.read", input: …, expect: … },  // StateVerification; required for consequential
                                                                    // operations unless `unverifiable: "<reason>"`
    handler: async (input, context) => { await context.effect.begin(); return … },
  }),
}
```

- Consequential operations **must** declare idempotency and either `verify` or an explicit `unverifiable` reason
  (conformance §14). This is the provider side of exactly-once.
- Typed client: the package also exports a generated typed facade (§10 of the developer experience):
  `stripe(ctx).customers.create(input, { idempotencyKey })`, which calls `ctx.integrations.invoke("stripe.customers.create", …)`.
  The facade is sugar over the registry call; it adds no second execution path.

---

## 7. Capability, authorization and runtime semantics

Execution path for every consumer (application code, `/appport`, MCP, EVE):

1. **Registry resolve:** `${provider}.${operation}` (FeltKit's single registry, `runtime.ts:728-739`).
2. **Access:** the caller holds the capability's `access` permission (application role).
3. **Connection selection:** `application` connection, or the acting person's connection (`onBehalfOf`, which a
   service principal must name; FeltKit `integrations.ts:264-275`).
4. **Grant / decision:** for person connections, AuthBoundry decides `authority` on the person's behalf
   (`decideAsExecutor`, `runtime.ts:836-868`), recording decision id and delegation id. For EVE, org-eve's `decide()`
   and approvals run first (§15); the host decision still runs.
5. **Execution:** handler with `context.connection` (§4); `effect.begin()` writes the call record before the effect.
6. **Outcome:** `succeeded | failed | unknown`; unknown is never re-sent; settlement by `verify` (§9).
7. **Evidence:** one call record per execution (§11).

**Host change (FeltKit):** today an agent on-behalf call to an integration capability is refused
(`runtime.ts:1054, 1098-1099`) and `onBehalfOf` on providers is refused (`runtime.ts:1001`). Both become: allowed
for person-owned connections when the delegation covers the person and AuthBoundry allows `authority`; refused
otherwise. Tests in §14.

**Execution location** is independent of distribution: the host runs the provider in-process today (FeltKit). The
contract keeps handlers free of host specifics (connection, effect and recorder are interfaces), so a host may run
them in a FeltKit remote executor or an AppPort-managed runner later. Credentials stay with whichever host executes
(`connection.fetch` is performed by the executing host). Customer-managed and hybrid placement: *Designed only.*

---

## 8. Webhooks and event normalization

```ts
webhooks: {
  verify(raw: Uint8Array, headers, secrets: string[], now): { id, type, occurredAt, payload } | WebhookRefusal,
  normalize?(event): { type: `${provider}.${string}`, data }   // provider-neutral event names
  events: { "payment.succeeded": schema, … },                   // declared, typed
}
```

- AppPort Services inbound gains **provider verifiers**: today it accepts only `x-appport-signature`
  (`webhooks/service.ts:532-562`). A provider package registers its verifier; Services keeps its durable intake
  (timestamp window, dedupe on `provider:eventId`, claim/lease/poison, operator retry), which is already *Tested*.
- Multiple secrets are accepted (rotation without downtime).
- Normalized events are delivered to application handlers and, where enabled, to EVE event subscriptions
  (org-eve `eve.events.deliver`) over the same path.

---

## 9. Errors, retries, idempotency and rate limits

- `ProviderError { code, status?, providerCode?, retryable, outcome: "failed" | "unknown" }`. `effectFailed(...)`
  (existing) means known-not-happened.
- **Retry rule (host):** retry only (a) before `effect.begin()`, or (b) after `effectFailed`, or (c) a provider
  marks the error `retryable` **and** the request carried an idempotency key the provider honors. Never retry an
  `unknown` consequential outcome; settle it by `verify`.
- Rate limits: providers parse their own headers (`Retry-After`, `Stripe-Should-Retry`) into
  `ProviderError.retryAfterMs`; the host schedules, never the provider.
- Idempotency keys come from the caller (domain-derived, e.g. SaaSKit's `charge:<invoice>:<attempt>`); the package
  requires one for consequential operations and never invents it.

---

## 10. Management UI contributions

No per-provider dashboard. The provider contributes **data**; the host renders one connections experience:

- `display` (§3), `connections.strategies` (§4: what to ask for), `configuration` schema, capability list with
  descriptions and authority, webhook endpoint and status, health.
- **AppPort Services** adds a `connections` management page and discovery entry (it has none today:
  `runtime/ui.ts:49-61`), driven by a host-implemented `ConnectionsView` protocol (list providers, connections,
  health, recent calls, webhook status; connect / disconnect / rotate actions routed to the host).
- **FeltKit Studio** already has an Integrations page (`dashboard/src/screens/Integrations.tsx`); it renders the
  same view.
- **org-eve** renders the same data as "what EVE can use" (capabilities granted to EVE), not a new store.

Optional provider-specific UI is a `defineServicesExtension` page (existing mechanism), never required.

---

## 11. Health and operational evidence

- **Provider health:** `instance.health()` (existing).
- **Connection health:** host-computed: credential present, last renewal result, `reconnect_required`, last call
  outcome, webhook last-received/last-failure.
- **Evidence:** one host call record per execution (FeltKit unifies `_feltkit_integration_calls` and
  `_feltkit_provider_calls`), containing capability, consumer, connection id (never a secret), decision id,
  delegation id, idempotency key, outcome, settlement and provider reference; AppPort Services effect evidence
  stays the gateway's record for services capabilities. A consumer's own evidence (org-eve `invocations`) links by
  call id (§15).

---

## 12. Versioning and compatibility

- Package semver. `contract: "appport.provider/2"`; a host refuses an unknown major contract with a clear error.
- Capability renames are breaking; schema widening is minor; tightening is major.
- `appport.provider/1` definitions (today's) keep working: start-time credentials, application connections only.
- SaaSKit's wire behavior is preserved across the extraction (§13: idempotency key formats, metadata keys,
  Stripe-Version, routes, work kinds).

---

## 13. Package trust and installation

- **Installation is explicit:** `npm install @appport/stripe` then declare it in the application
  (`feltkit({ providers: { stripe: { module: "@appport/stripe" } } })`, existing loader `runtime/providers.ts:42-60`).
  No discovery executes code that the application did not declare.
- Provider code runs inside the host process with host privileges; the contract limits what it receives
  (per-call connection, `fetch` by default, no raw database), but a malicious package is not contained. Trust is
  therefore the npm supply chain: exact versions in the lockfile, npm provenance on `@appport/*` packages, and
  review of provider updates. (Running providers in an isolated runner is a later option, §7.)
- `@appport/*` provider packages live in **rkendel1/appport-services** under `providers/<name>` (canonical home);
  `@appport/github` stays in rkendel1/github-integration (it already publishes the name) and adopts the contract.

### Stripe extraction boundary (from the saaskit baseline)

| Moves to `@appport/stripe` | Stays in SaaSKit | `@appport/stripe/testing` |
|---|---|---|
| HTTP client, form encoding, Stripe-Version, timeout; error mapping; customer, checkout session, payment intent, refund, payment-method and payment-intent operations (idempotency key required); webhook verify (multi-secret, tolerance) and normalization (metadata keys configurable); key-mode detection (`rk_` fixed); `refund.failed` | Payments component shell and routes (`/stripe/webhook`, `/stripe/status`), work loop and retry policy, `perform` mapping and idempotency key formats, lifecycle clock, all of `feltkit/` (billing, dunning, entitlements, invoices, `provider_events` dedupe), UI | Simulator, test cards, payload signer, checkout helpers (dynamic import only; never in the production path) |

---

## 14. Conformance testing

`@appport/testing` gains `providerConformance(definition)`, run by every provider package's CI:
1. Every capability has non-generic input and output schemas.
2. Every consequential capability declares idempotency and `verify` or `unverifiable`.
3. Handlers call `effect.begin()` before any consequential request (checked against a recording connection).
4. No raw credential use unless the strategy declares `rawCredential`.
5. Webhook verify refuses: bad signature, stale timestamp, missing header; accepts rotated secrets.
6. Host-level authorization tests (FeltKit): a connection made by an administrator gives **no** access to a
   consumer without the grant; a person's connection is never used for another person; EVE acting for a person
   without delegation is refused; revoking a connection or a grant refuses the next call.

Real-provider tests are separate, opt-in suites (Stripe test mode, GitHub with a test account) with evidence
recorded; simulator suites stay for determinism.

---

## 15. EVE and MCP

- **MCP:** provider capabilities are already in FeltKit's registry, which feeds MCP (`server/mcp.ts:210`). Add a
  test that a provider capability is listed and that `mayInvoke` filters it.
- **EVE (org-eve):** a FeltKit application publishes its provider capabilities in its `eve-capabilities/1`
  manifest from the same registry entry (name, schema, effect, verify); `actingFor` maps to `onBehalfOf`; the
  application declares `enforces: ["actingFor"]` only for person-owned connections. org-eve's `decide()`, approvals
  and digest binding run first; FeltKit's decision runs at execution. org-eve's `invocations` row and FeltKit's call
  record are linked by call id (new field on both).

---

## 16. Phased plan (each phase a separate PR with its own tests)

| # | Repo | Deliverable | Tests |
|---|---|---|---|
| 1 | appport-services | This RFC | review |
| 2 | appport | `@appport/core`: connections, per-call `context.connection`, `contract: appport.provider/2`, webhooks declaration; `@appport/testing`: `providerConformance` | unit + conformance self-tests |
| 3 | feltkit | Host: provider connections via existing OAuth/custody; `onBehalfOf` for person connections; unified call record; `app.integration` as inline provider; agent on-behalf to provider capabilities | existing 43 + 16 pass; new authorization tests (§14.6) |
| 4 | appport-services | Inbound provider verifiers; `connections` management page; fixes found in the baseline (4 capabilities without `invoke()` handlers; secret/file collections missing from `SERVICE_OWNED_COLLECTIONS`; extensions get the raw db; no CSP) | 468 + new |
| 5 | appport-services `providers/stripe` | `@appport/stripe` + `/testing` | conformance, simulator, **Stripe test mode** |
| 6 | saaskit | Consume `@appport/stripe`; behavior preserved | 33/33 + new |
| 7 | github-integration | `@appport/github` 2.0 on the contract; remove its own db/AuthBoundry/evidence | conformance + existing behavior |
| 8 | feltkit / org-agent | EVE publication and MCP test (§15) | new |

**Open questions for review:** GitHub App strategy in phase 7 or later; whether `ConnectorService` is deprecated or
kept for raw application HTTP; npm provenance requirement for third-party providers.

---

## As built: Phase 2 (2026-12-06, rkendel1/appport#303, merged)

Recorded after implementation; the proposal above is unchanged.
- Capabilities remain an array of `providerCapability({ name: "<provider>.<operation>" })`, not a keyed record.
- `idempotency` accepts the existing `"supported" | "unsupported"` or `{ required, header? }`; a required key
  missing at call time is refused before the handler (`IDEMPOTENCY_KEY_REQUIRED`).
- `verify` remains the existing settlement function `(call, { runtime, signal }) => EffectVerification`;
  conformance also accepts a declared `integration.verify` state method.
- Provider-specific strategies are `{ kind: "custom", name, rawCredential? }` (e.g. GitHub App); one strategy per kind.
- `WebhookRefusal` carries `reason: missing_header | bad_signature | stale_timestamp | malformed`; `verify` may be async.
- Conformance check 3 allows safe reads (GET, HEAD, OPTIONS) before `effect.begin()`.
- Retry rule (c) (§9) is documented in core and applied by hosts; core still records every unknown outcome.
- `providerConformance` is exported from `@appport/testing/providers` (the package root imports vitest).
