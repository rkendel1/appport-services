# AppPort integration ecosystem: status, decisions and plan (2026-12-06)

Follows RFC 0001 (`docs/rfcs/0001-provider-service-contract.md`, merged in #57) and the owner's follow-up directive
("Connector Ecosystem, Separation, and Repeatability"). Repository state, executable tests and runtime behavior are
authoritative; this document records them as of the date above.

**Labels:** *Implemented* / *Tested (simulator)* / *Tested (sandbox)* / *Tested (live)* / *In progress* (open PR or
running work) / *Designed* / *Missing* / *Not verified*.

## 1. State of the repositories

| Repository | State | Relevant change |
|---|---|---|
| rkendel1/appport | main includes #303 (merged); **not published**: npm `@appport/core` is still 1.13.0 | `appport.provider/2`: connections, per-call `connection`, `ProviderError`, idempotency, webhooks, `providerConformance` (`@appport/testing/providers`). 2133 tests pass |
| rkendel1/appport-services | main includes #57 (RFC). #58 open | #58: baseline security fixes; provider webhook verifiers; raw-body fix for inbound HTTP. 485 + 16 browser pass |
| rkendel1/feltkit | 0.6.0 published. Phase 3 (provider host v2) in progress | — |
| rkendel1/appport-services `providers/stripe` | Phase 5 (`@appport/stripe`) in progress | — |
| rkendel1/github-integration | `d51dcd1`, npm 1.0.2; unchanged | Not on the contract |
| rkendel1/saaskit | `8ead17d`; unchanged | Own Stripe code (Phase 6) |
| rkendel1/org-agent | EVE reaches applications only through `eve-capabilities/1` | No provider path yet |

## 2. Constraints from the directive: status

| # | Constraint | Status | Evidence / gap |
|---|---|---|---|
| 1.1 | Provider packages are independent distribution units | **Partial** | Contract merged (appport#303). `@appport/stripe` in progress. `@appport/github` is not a provider (own FeltDB, own AuthBoundry client, generic schemas) |
| 1.2 | One authoritative implementation of each shared concern | **Partial** | Connections, OAuth and custody: one host implementation (FeltKit, owner decision 2026-12-06). Duplicates still present: FeltKit `app.integration` and `providers` (Phase 3 unifies), AppPort `ConnectorService`, `@appport/github`'s own stack, intelligence providers. Durable retry scheduling: two mechanisms (AppPort Services jobs, FeltKit work queue) — decision DEC-3 |
| 1.3 | Connection ≠ grant ≠ capability ≠ execution ≠ evidence | **Designed**; tests in Phase 3 | RFC §2; FeltKit decides per call on behalf of the person (`integrations.ts:264-288`) |
| 1.4 | Execution location independent of distribution | **Partial** | Contract is host-agnostic (the host performs `connection.fetch`); only the in-process FeltKit host exists. AppPort-managed, customer-managed and hybrid executors: **Missing** (not needed for the next slices) |
| 1.5 | Consumers don't implement integrations | **Missing** for SaaSKit (own Stripe until Phase 6) and EVE (no provider path). MCP: by construction through FeltKit's registry, **Not verified** (no test) |
| §2 | Contract items 1–15 | see §3 | |
| §6 | AppPort Services UI is the authoritative management surface | **Missing** | No connections page in Services (`runtime/ui.ts:49-61`); today's only UI is FeltKit Studio Integrations |
| §9 | Cross-provider workflow | **Missing** | Needs four providers and sandbox accounts (§5) |

## 3. The provider contract (directive §2): what exists

| # | Contract item | Status | Where |
|---|---|---|---|
| 1 | Identity and metadata | Implemented | `ProviderDefinition` `id`, `version`, `display` (core) |
| 2 | Registration and version compatibility | Implemented | `contract: appport.provider/1|2`, unknown refused (`providerContract`) |
| 3 | Authentication methods, OAuth scopes | Implemented (as data) | `connections.strategies`: apiKey, oauth2, custom |
| 4 | Connection create, validate, refresh, revoke | **In progress** (host) | FeltKit Phase 3, reusing `oauth-credentials.ts` |
| 5 | Capability declaration and discovery | Implemented | `providerCapability`, registry |
| 6 | Typed operations, validation | Implemented | `@appport/schema` input/output; conformance check 1 |
| 7 | Authorization per operation | Implemented (declaration); **In progress** (enforcement) | `authority`; host decision in Phase 3 |
| 8 | Error normalization | Implemented | `ProviderError` |
| 9 | Rate limits, pagination, retry | **Partial** | `retryable`, `retryAfterMs` exist. **Pagination: Missing** (DEC-2) |
| 10 | Webhooks: verification, normalization, delivery | **Partial** | `webhooks.verify/normalize/events` (core); Services verifiers (#58). **Registering webhooks with the provider and delivering normalized events to consumers: Missing** (DEC-4) |
| 11 | Health and diagnostics | Partial | Provider `health()`; connection health in Phase 3 |
| 12 | Evidence and provenance | **In progress** | One host call record (Phase 3); Services gateway evidence |
| 13 | Management UI metadata | Implemented (metadata); page **Missing** | `display`; DEC-1 |
| 14 | Compatibility and migration | Implemented | v1 providers unchanged |
| 15 | Fixtures, simulators, sandbox conformance | Partial | `providerConformance` (checks 1–5); sandbox process: `PROVIDER-TEST-CREDENTIALS.md` |

## 4. Decisions to resolve before the next provider

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| DEC-1 | Which surface is authoritative for connection management | **AppPort Services** renders the authoritative page from a host-implemented `ConnectionsView` protocol (list providers, connections, health, grants, calls, webhook status; connect/disconnect/rotate routed to the host). FeltKit Studio and org-eve render projections of the same data; neither stores connection state of its own. This follows the directive §6 and the owner's ownership decision (host keeps the state) | Slice S5 |
| DEC-2 | Pagination in the contract | Add a provider-neutral cursor shape (`{ items, next?: opaque }` with `cursor` input) **only when GitHub (S3) needs it**, in core, as an additive change; providers translate their own (Link headers, `starting_after`, `cursor`) | S3 |
| DEC-3 | Durable retry scheduling: AppPort Services jobs vs FeltKit work queue | Workflow steps use **AppPort Services jobs** (durable, leased, idempotent, already tested) as the one scheduler; FeltKit's work queue becomes the host implementation of jobs or is retired for this purpose. Provider calls themselves are never auto-retried after an unknown outcome. **Owner decision needed** before the cross-provider workflow (S10), not before S2–S6 | S10 |
| DEC-4 | Delivering normalized provider events to consumers | Services inbound (verified, deduplicated) → one event bus → FeltKit app handlers and org-eve event subscriptions (`eve.events.deliver`, org-agent #70). Registering webhook endpoints at the provider is a provider operation (e.g. `webhook_endpoints.create`) invoked by the host during connection setup | S8 |
| DEC-5 | Where sandbox credentials live | A **dedicated cloud environment** for provider sandbox tests, not the Default environment shared by every session (see `PROVIDER-TEST-CREDENTIALS.md`). **Owner action** | S2 real-mode, S10 |
| DEC-6 | `@appport/github` home and version | Stays in rkendel1/github-integration (it owns the npm name); conformance is a breaking change → **2.0.0** | S3 |

## 5. Plan: independently mergeable slices

Each slice: its own PR(s), its own tests, and the acceptance criteria below. Order follows directive §12.

| Slice | Deliverable | Acceptance criteria (measurable) | State |
|---|---|---|---|
| S1 | Contract finalized | RFC 0001 "as built" section records Phase 2's deviations (§7 of this plan); core merged; **core, testing, sdk, server, mcp published** by the owner | Contract merged; publish pending (owner) |
| S2 | `@appport/stripe` | Conformance passes; simulator suite passes; the defects fixed (`rk_live_`, `refund.failed`); **real test-mode suite passes** when the key is provided (evidence file per the credentials process) | In progress |
| S3 | `@appport/github` 2.0 on the contract | Own FeltDB, AuthBoundry client and evidence removed; real schemas; conformance passes; existing 38 tests' behavior preserved or deliberately changed and documented; pagination via DEC-2 | Not started |
| S4 | Provider package template | `providers/_template` (or a `create-appport` generator) producing a package that passes conformance unmodified except provider-specific code; documented step-by-step path | Not started |
| S5 | Management: `ConnectionsView` protocol + Services connections page | Page lists installed providers, capabilities, connections, health, grants, calls, webhook status; connect/OAuth/rotate/revoke work end to end against the FeltKit host; browser tests; Studio renders the same data | Not started (needs Phase 3) |
| S6 | FeltKit host (Phase 3) | Authorization tests (RFC §14.6) pass; one call record; existing 43+16 tests pass; e2e suite passes | In progress |
| S7 | SaaSKit consumes `@appport/stripe` (Phase 6) | 33/33 existing tests pass; routes, functions, work kinds, idempotency key formats and metadata keys unchanged (regression tests assert them); no Stripe client code left in SaaSKit | Not started |
| S8 | EVE and MCP reuse | A provider capability listed over MCP and filtered by `mayInvoke` (test); a FeltKit app publishes provider capabilities in `eve-capabilities/1`; org-eve invokes one with `actingFor`→`onBehalfOf`; org-eve's invocation and FeltKit's call record linked by call id; EVE refused without a grant (test) | Not started |
| S9 | `@appport/slack` | Built from the template; **zero platform files changed**, or each change justified as provider-neutral; conformance; sandbox evidence | Not started |
| S10 | Google, Shopify, then QuickBooks; cross-provider workflow | Shopify order → Stripe payment → QuickBooks entry → Slack message, executed against sandboxes, with grants, durable steps, idempotency, a forced failure and recovery, and evidence across steps; the workflow consumer contains no provider-specific logic | Not started (DEC-3, DEC-5) |

## 6. Repeatability metrics (measured per slice from S3 on)

| Metric | How measured |
|---|---|
| Shared vs provider-specific code | Lines in the provider package vs lines it imports from `@appport/*` |
| Platform files changed to add a provider | `git diff --stat` on appport, appport-services, feltkit for the provider's slice (target: 0) |
| Consumer code to use a provider | Lines in the consuming app to install, connect and call one operation |
| Duplication across providers | Similarity scan across `providers/*/src` (shared helpers belong in a utility package, not copied) |
| Provider logic leaking into consumers | grep of provider names / API paths in consumer repos |
| Independent upgrade/removal | Remove or bump one provider; all other providers' tests still pass |
| Conformance without touching other providers | The new provider's PR changes no other provider's files |

## 7. As built (Phase 2) vs RFC 0001

Recorded here and in the RFC's "As built" addendum: capabilities remain an array of `providerCapability({ name })`;
`idempotency` accepts the existing `"supported" | "unsupported"` or `{ required, header }`; `verify` remains the
existing settlement function (conformance also accepts `integration.verify`); provider-specific strategies are
`{ kind: "custom", name }` with one strategy per kind; `WebhookRefusal` carries a reason
(`missing_header | bad_signature | stale_timestamp | malformed`); conformance check 3 allows safe reads before
`effect.begin()`; retry rule (c) is documented in core and applied by hosts.

## 8. Owner decisions (2026-12-06)

- **DEC-3, approved: AppPort Services jobs are the authoritative scheduler for integration workflow steps.**
  - **One of each:** durable job identity and lifecycle, retry policy and attempt history, and authoritative record
    of execution state.
  - **FeltKit's role:** it may submit, observe and present integration jobs. It must not independently schedule the
    same integration workflow step.
  - **FeltKit's work queue** remains for genuinely local application work that is not an AppPort-managed
    integration job.
  - **No dual-scheduler arrangement.** S10 starts only after this job model is implemented and tested.
- **DEC-5, approved: a dedicated sandbox environment for provider test credentials.** Requirements:
  - explicit isolation from other environments;
  - provider-specific secret attachment through the proxy only;
  - restricted test accounts and permissions;
  - auditable rotation and ownership;
  - no credential exposure to application code, logs or test artifacts;
  - no fallback to production credentials.

  Real-provider suites stay opt-in. **No Stripe key means no Stripe real-mode execution;** the key is not a
  dependency for completing the package architecture.
- **Core publishing, approved.** Publish the merged, compatible set `@appport/core`, `@appport/testing`,
  `@appport/sdk`, `@appport/server` and `@appport/mcp` before any provider depends on them from npm. Before
  recording the exact published versions, verify:
  - package contents;
  - dependency versions;
  - exports and TypeScript declarations;
  - clean-install behavior.

  Providers must never depend on unpublished workspace artifacts. Publishing is independent of the Stripe key.

### Additional requirements (apply to every slice)
- **R1. Independently reproducible conformance.** A clean checkout of a provider installs from the registry, runs
  its deterministic suite, and produces the same conformance result, without access to another provider's
  repository or any local development environment.
- **R2. Upgrades without consumer rewrites.** Consumers depend on capabilities and the stable contract, never on
  provider internals. Tests show a provider can be upgraded or removed independently, within its declared
  compatibility contract.
- **R3. Credential safety is tested, not only documented.** Negative tests prove credentials cannot appear in
  provider inputs, process arguments, logs, generated evidence or package artifacts. A live credential is rejected by
  every real-mode suite, including attempts to bypass the normal selection path.

### The acceptance criterion for the platform
**After GitHub, Stripe and Slack, adding another provider is predominantly provider-specific work.**
- No new credential architecture, authorization client, evidence store or scheduler.
- The fourth provider is measurably easier to implement than the first (metrics in §6).

If not, the integration platform is not finished.
