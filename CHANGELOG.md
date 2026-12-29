# Changelog

All notable changes to `@appport/services`. Releases before 0.6.0 are described in the git history.

## 0.28.1

Released with `@appport/runtime` 0.27.1, `create-appport` 0.1.41, `@appport/physical` 0.3.0 and the first release of `@appport/feltdb` (0.1.0).

**FeltDB 0.31.** `@feltdb/core` 0.31.0 is the newest published (there is no 0.31.1), and the suite passes against it. It refuses an option
it would ignore, which exposed one in `createServices`: its own `now` option (the host's clock, 0.28.0) reached `createFeltDB`, which now
answers `CONTRACT_UNSUPPORTED`. `now` no longer goes there. The peer range is unchanged (`>=0.16.1 <1.0.0`); the fix works on older
versions too. A host that passes both `memory` and `path` now gets FeltDB's refusal, not a silent choice of memory; pass one.

- `@appport/physical` 0.3.0: a Home Assistant adapter (WebSocket API, as a user who is not an administrator), with snapshot and live tests.
- Development dependency `@feltdb/core` ^0.31.0; `@appport/feltdb` builds against it (and `@appport/core` ^1.17.0, TypeScript 7.1.2).
  `tests/durable-state-host.test.ts` now runs its embedded part against 0.31, where it was skipped, and passes.
- **`@appport/feltdb` 0.1.0 is released** (see the 0.27.0 notes below for what it is). Its own suite imports
  `@appport/testing/durable-state` (1.8), which is not published (it is on an unmerged branch of `rkendel1/appport`), so the package
  has no lockfile or CI job, and it is gated by the root suite (`tests/durable-state-host.test.ts`, which runs it against
  `@feltdb/core` 0.31.0) and by installing its packed tarball into a clean folder and running `examples/durable-state`. It is built
  from `src/` alone (`tsconfig.build.json`). Move it into the provider loop of the publish script when `@appport/testing` 1.8 is out.

## 0.28.0

Released with `@appport/runtime` 0.27.0 and `create-appport` 0.1.40, alongside `@appport/imessage` 0.1.0 (first release),
patch releases of `@appport/stripe`, `@appport/google-calendar`, `@appport/microsoft-calendar`, `@appport/slack`,
`@appport/prodigi` (0.1.1), `@appport/physical` (0.2.1) and `@appport/identity-providers` (0.1.1), which carry the dependency
updates below. `@appport/feltdb` is still not released.

**Upgrading.** Express is now version 5 (`express` ^5.3.0): a host that mounts our routers into its own app should run Express 5
too, and the routers' types are `@types/express` 5's. Route parameters are always strings here, and no route uses a wildcard.
`@appport/core` is now ^1.17.0 (was ^1.15.1).

### Dependencies

- `@appport/core` ^1.17.0 in `@appport/services` and every provider; `express` ^5.3.0; `express-rate-limit` ^8.7.6;
  `jose` 6.3.1 (`@appport/identity-providers`); `mqtt-packet` 10.0.0 (`@appport/physical`).
- Built with TypeScript 7.1.2 and `@types/node` 26.6.12 in every package. TypeScript 7 has no JavaScript compiler API, so the
  one test that reads types with it (`tests/support/record-types.ts`) uses `typescript6` (TypeScript 6.0.3), a dev dependency.
- Test tooling: `@appport/sdk` ^1.17.0, `@appport/testing` ^1.7.5, `@feltdb/core` ^0.28.0, `axe-core` ^4.14.1,
  `playwright-core` ^1.66.1.
- `tests/durable-state-host.test.ts` reports its embedded part as skipped while the installed `@feltdb/core` is older than 0.29,
  as it already does for the server part; it failed before, on a clean checkout, for that reason.

### Changes

- **`createServices({ now })`: the host's clock for durable work.** When a job is due, its leases, when a failed job
  is retried, and the time `transaction()` stamps on what it stages (`tx.queueJob`, webhook deliveries,
  notifications) follow the clock the host passes; the default is still the system clock. `JobService` and
  `JobWorker` already took one, but `createServices` did not pass it, so a host on its own clock (FeltKit's
  `createTestApp({ clock: manualClock() })`) saw jobs scheduled on wall time and a retry it could not reach without
  waiting. Found by FeltKit's workflow probe (tests/probes in rkendel1/feltkit).

- **Anthropic accepts any Claude model id** (`modelSelection: "free"`, as OpenAI). It used to accept only the ids its
  catalog listed, so a model released after this package (`claude-haiku-5-5`, `claude-sonnet-5-6`) was refused until a
  new release listed it. The id is still checked for form; Anthropic refuses an unknown one when it is called. The
  catalog's suggestions are the current models: Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5. Found by
  FeltKit's real-provider test (rkendel1/feltkit tests/probes/GAPS.md, G-10).

## 0.27.0

Released with `@appport/runtime` 0.26.0 and `create-appport` 0.1.39. `@appport/physical` 0.2.0, `@appport/piece-appport` 0.1.0 and
`@appport/activepieces-demo` 0.1.0, described below, are on npm since 23 December. `@appport/imessage` is released with 0.28.0.

**Upgrading.** An endpoint registered with one of the internal addresses named under *Webhook and outbound destinations* stops
receiving deliveries, and `appport.toml` is read more strictly (*Reading `appport.toml`*).

### FeltDB (`@appport/feltdb` 0.1.0, released with 0.28.1)

New provider package `providers/feltdb`: AppPort's durable-state contract, `org.appport.durable-state`, over a FeltDB store embedded in
the host or a FeltDB server. An application written to the contract does not know which, and moves from one to the other by
configuration. Its tests run AppPort's conformance suite for the contract with processes killed and answers lost. It is not published:
it needs `@feltdb/core` 0.29 or later.

AppPort Services runs it. A provider may now offer a contract's operation under the contract's own name (`state.read`), not only
under its own prefix (`feltdb.…`), so an application calls the contract and never names the store. Two providers of the same
operation are refused at start: the host's registration decides which one answers. `integrations.providers.read` says which
contract operation each capability `fulfills`. Providers whose capabilities have their own prefix are not affected.

`examples/durable-state` is an application and a host to start from. When a hosted provider does not start and the host gave no `log`, the
error now says how to see the reason, which goes to the host's log only.

### iMessage (`@appport/imessage` 0.1.0)

New provider package `providers/imessage`: send iMessages with text and files, react to them, answer, edit and take back,
read conversations and who is in them, begin groups and add or remove people, see who has a message, who read it and who
types, say so for the account, and receive messages, what is done to them,
attachments, receipts and changes of groups as durable AppPort events. Files are kept in the application's own storage; events carry references.
Each account is connected by a companion process, `bridges/imessage`, which is written in Rust, builds on
[imsg](https://github.com/ehmo/imsg) and has [imsg's license](bridges/imessage/LICENSING.md), not this repository's. No npm
package contains or needs it. Tested against a local stand-in for Apple's servers, **not against Apple**.
[What it does and needs](docs/integrations/IMESSAGE.md).

For whoever has tried it from this repository: `imessage.recipients.resolve` now takes a permission of its own name, not
`imessage.read`; a group's `conversation.id` is always `group:<Apple's id>`, never made of who is in it; and what the
bridge says of a failure is in `details.why`, so AppPort Services reports the failure's code as the reason.

Since then: a reaction, an edit or taking back that others make is `imessage.message.reaction`, `.edited` or `.unsent`, and
no longer `imessage.message.unsupported`. `imessage.message.delivered` and `.read` come once for each person, not once for each of
their devices, and never for another device of the account itself.

### Details of a provider's failures

- `IntegrationError.failureDetails`: what a provider says beside the code of a failure that its capability declares, such as
  which recipients cannot be reached. It was dropped before, and only the code came through. The details of any other
  failure still are.

### Idempotent enqueue

- Fixed: two jobs whose payloads differ only in a `Date` counted as the same when enqueued with the same idempotency key, so the second
  one was dropped without an error. A `Date` now counts as the text it is stored as, and the second enqueue is a `CONFLICT`. FeltDB's
  job store refuses a `Date` in a payload, so this concerns other stores. A payload of plain JSON has the same digest as before; a job
  with a `Date` that was enqueued before the upgrade conflicts when it is enqueued again with its key.

### Webhook and outbound destinations

- Security: more spellings of internal addresses are refused, for example `http://[::169.254.169.254]/`: IPv4-compatible (`::/96`),
  IPv4-translated, 6to4, Teredo and local-use NAT64 IPv6 addresses, whatever IPv4 address they carry, `2001:2::/48`, and
  Azure's host service `168.63.129.16`. NAT64's `64:ff9b::/96` is still judged by the IPv4 address it carries, now in
  every spelling. An endpoint registered with such an address no longer receives deliveries
  ([docs/WEBHOOK-SECURITY.md](docs/WEBHOOK-SECURITY.md#ssrf--private-destination-policy)).

### Reading `appport.toml`

- `appport.toml` is read by `smol-toml` instead of `@iarna/toml`, whose last stable release is from 2020. Syntax errors have
  other wording and still show the line. Two things that were accepted are now syntax errors: opening a table that
  dotted keys defined (`webhooks.delivery.retries = 2`, then `[webhooks]`), which TOML forbids, and an integer beyond
  2^53 - 1, which failed with an unrelated error before when it was the value of a known setting.

### Files for hosted providers

- `providerFiles(() => services, { keepDays?, url? })`: a provider reads a file as the caller of the running call, and keeps
  one as the application's service principal, with resumable uploads ([docs/files.md](docs/files.md#for-providers)).
- A provider's `INVALID_INPUT` is now reported as `INVALID_REQUEST` with its reason, not as a failure of the provider.

### `@appport/piece-appport` 0.1.0

New: a piece that turns the capabilities and events of any AppPort application into
[Activepieces](integrations/activepieces/README.md) steps, triggers and MCP tools. `npm run publish:packages` packs and
publishes it. With it come its contract tests and a demo of a small fulfillment center.

### `@appport/activepieces-demo` 0.1.0

New: `npx @appport/activepieces-demo` starts that demo with Docker: Activepieces' released image, an order database and the
floor, with the piece and everything else from npm. The station is simulated. A language model is optional. Fixed on the
way: the gate stayed open after a package had passed, so one that followed within four seconds was refused; the assistant
sent settings that current models of some providers reject.

### `@appport/physical` 0.2.0

- **Typed operations** (`@appport/physical/typed`): the capabilities and events of chosen resources as AppPort
  capabilities and events with their own names, descriptions and schemas, so a client that knows only the manifest can
  show a form or a tool for a device. Same permissions, agent rule, idempotency and outcomes as `physical.actuate`.
- `publishPhysicalEvents` moves the provider's events to the application's own, confirming one only after it was kept.
- AppPort's `x-appport-*` annotations are accepted in a resource's schemas (a typed input could not say its unit).

## 0.26.0

Released with `@appport/runtime` 0.25.0 and `create-appport` 0.1.38, alongside the first release (0.1.0) of
`@appport/physical`.

### Integrations: hosted providers

- A provider that declares no `connections` can be registered: the host starts it once with `config` and start-time
  `credentials` from custody (`tenantId` says whose), and AuthBoundry decides every call on the provider, with the inputs
  the capability names in `attributes.authorizationInputs`. New: `integrations.startProviders()`, `integrations.close()`,
  `IntegrationsOptions.log`, and the management capability `integrations.providers.start` (only when one is registered).
  `allowedHosts` is optional in the type; it is still required for a provider with connections.
- New provider package `@appport/physical` 0.1.0: `providers/physical`.

## 0.25.0

Released with `@appport/runtime` 0.24.0 and `create-appport` 0.1.37.

**Upgrading.** Clients of `createUploadUrl` must send the returned `upload.headers` with the `PUT`. The services
contract is version 6: a promoted contract must add the new `files` and `file_uploads` fields.

### Files: placement and verified direct uploads

- **Placement.** `files.objectStores` (several named destinations) and `files.placement`
  (`StoragePlacementConfig` or a `StoragePlacementResolver`; precedence override > category >
  environment > application > organization > default). The decision is persisted on the file
  (`placement`, `objectStore`, `provider`, `category`) and never changed by a configuration change.
- **Constrained direct uploads.** `createUploadUrl` signs the exact length, content type and
  `If-None-Match: *`; clients must send `upload.headers` (**contract change**). Optional `checksum`.
- **Verified, idempotent confirmation.** `confirmUpload` checks the intent's expiry and the stored
  object's size, type and checksum (computed from the object when the store reports none), records
  the checksum, and returns an already-ready file unchanged.
- **Retryable byte release.** A deleted file whose byte release failed is retried by `delete` and
  `sweep` (`bytesReleasedAt`); abandoned direct-upload objects are removed after their URL expires.
- `ObjectMetadata` from `head` (size, content type, checksum, etag); `PresignPutOptions`.
- `files.destinationPolicy`: the destination policy for the object stores alone (default
  `outboundDestinationPolicy`). A host whose operator configured a loopback or private store admits it
  without widening integrations, webhooks or intelligence.

### Prodigi print fulfillment

- **`@appport/prodigi` 0.1.0** (new package, published independently of the chain; no `@appport/services` change).
  An `appport.provider/2` provider for Prodigi print-on-demand: product print areas, quotes, idempotent orders with
  tracking, and cancellation through the host's connection. `localInvoker` hosts it server-side without a published
  host; the `@appport/prodigi/testing` export carries an in-process and HTTP-served simulator and the conformance
  harness. Asset URLs must be https (plain http only to localhost stand-ins). See the
  [package README](providers/prodigi/README.md) and the [integration contract](docs/integrations/INTEGRATION_CONTRACT.md).

## 0.24.0

Released with `@appport/runtime` 0.23.0 and `create-appport` 0.1.36, alongside the first releases (0.1.0) of
`@appport/stripe`, `@appport/google-calendar`, `@appport/microsoft-calendar`, `@appport/slack` and
`@appport/identity-providers`.

**Dependencies.** Requires `@appport/core` ^1.15.1, `@appport/protocol` >=1.9.1, `@appport/schema` 1.2.4 and
`@appport/authorization` 1.4.2. The providers pin the same `@appport/protocol`, `schema` and `authorization`.

### Packaging

- **License: Apache-2.0** (SV-2), as the other `@appport/*` packages. Every package here (`@appport/services`, its
  runtime, `create-appport`, the providers) declared ISC with no license file; each now declares `Apache-2.0` and ships
  the license text (`LICENSE`). Vendored code under `vendor/` keeps its own license.
- **Engines: Node 26.** `engines.node` is `>=26` for every package (the providers and identity providers declared
  `>=20.3`), and CI runs Node 26.
- **Package metadata.** `package.json` declares `repository`, `homepage` and `bugs`
  (`github.com/rkendel1/appport-services`) and `engines.node` `>=26`, the stack's standard and the version CI tests.
- **Docs: the configuration export is configuration only.** [configuration.md](docs/configuration.md#export-and-import-between-environments)
  states that the export document (which `feltkit config export` writes) holds variables, credential references,
  webhook endpoints and schedules, and no application data or Services records: it is not a backup.

### Sign in with Google and Apple

- **`@appport/identity-providers` 0.1.0.** Google (OpenID Connect) and Apple provider adapters for an identity
  authority: discovery, JWKS rotation, ID-token verification, single-use state, nonce, PKCE and browser binding. It
  creates no sessions; the authority implements `IdentityAuthority`. The AuthBoundry integration is not released yet.
  Verified against simulators only. See [identity architecture](docs/integrations/IDENTITY_ARCHITECTURE.md).

### Integration host

- **Durable provider connections.** Services hosts `appport.provider/2` providers: connection lifecycle, OAuth 2.0 with
  PKCE, token custody and renewal, revocation, and provider calls through the gateway with AuthBoundry authorization,
  idempotency and evidence. Configure with the `integrations` option of `createServices`. See
  [the provider contract](docs/integrations/PROVIDER_CONTRACT.md),
  [the security model](docs/integrations/SECURITY_MODEL.md) and [operations](docs/integrations/OPERATIONS.md).
- **Calendar sync.** One engine for Google Calendar and Microsoft Outlook: push subscriptions, renewal,
  reconciliation and normalized events. See [calendar sync](docs/integrations/CALENDAR_SYNC.md).
- **Inbound provider events.** Account routing, delivery authorization and interactions, used by Slack. See
  [Slack](docs/integrations/SLACK.md).
- The calendar and Slack providers are verified against their simulators only, not against the live services.

### Fixes and hardening

From RFC 0001 phase 4 (part 1). No public API removed or changed in shape.

- **Webhook management in `appport()` applications.** `app.webhooks` and the runtime's HTTP server now include
  delivery reads (`/_appport/webhooks/deliveries`) and inbound integration management
  (`/_appport/webhooks/integrations`). Both were missing, so an application could receive inbound webhooks but not
  register an integration over HTTP. Each route is authorized by its own capability.
- **`invoke()` handlers for four capabilities.** `webhooks.integrations.read` (integrations, or with `integrationId` one
  integration's inbound events), `webhooks.integrations.remove`, `webhooks.integrations.rotate` and
  `webhooks.inbound.retry` were declared invocable but had no handler, so `invoke()` threw a `TypeError`. They now call
  the same `WebhookService` methods the management routes use, each authorized by the gateway. A test asserts every
  invocable capability has a handler.
- **Service-owned collections.** `SERVICE_OWNED_COLLECTIONS` now includes `Secrets`, `SecretVersions`,
  `SecretAuditEvents`, `intelligence_usage`, `file_objects`, `file_object_chunks`, `file_uploads` and `file_usage`, so
  application state (`state.collection`, `state.subscribe`) and transactions (`tx.collection`, `tx.addOperation`) refuse
  them. A test asserts every collection in `SERVICE_REQUIREMENTS` is reserved.
- **Extensions get a guarded db.** An extension's `context.db` is the host instance behind `guardApplicationDb`:
  service-owned collections and effect evidence are refused on every path that names a collection, and raw operation
  replay (`applyOperations`, `synchronizeWith`, …) is refused. The gateway keeps the raw instance.
- **Content-Security-Policy on management pages.** Each page is served with `default-src 'none'`, `script-src` and
  `style-src` as SHA-256 hashes of exactly the inline scripts and stylesheet it carries (no `'unsafe-inline'`),
  `connect-src 'self'` (plus the `basePath` origin), `img-src 'self' data:`, `base-uri 'none'`, `form-action 'self'`,
  `frame-ancestors 'none'`, `object-src 'none'`. `renderManagementPageWithPolicy` returns the page and its policy.
- **Inbound provider verifiers** (RFC 0001 §8). `WebhookService.registerInboundVerifier(provider, verifier)` and
  `appport({ inboundVerifiers })` verify a provider's deliveries in its own signature format. The verifier has
  `@appport/core`'s `webhooks.verify` shape (`verify(raw, headers, secrets, now) → { id, type, occurredAt, payload } |
  { refused, reason, message }`). The durable intake is unchanged around it; dedupe is on `<provider>:<event id>`;
  refusals are recorded as gateway evidence and `webhook.inbound.rejected` audit events. AppPort's scheme stays the
  default. A signing credential may hold several secrets (a string array or `{ signingSecrets }`) for rotation without
  downtime; any of them verifies, under either scheme. `InboundWebhookRequest.rawBody` also accepts bytes, and
  `InboundWebhookEvent` gains optional `providerEventId` and `type`. Tests: `tests/provider-webhook-verifiers.test.ts`
  (Stripe-style and GitHub-style fixtures in `tests/support/provider-verifiers.ts`).
- **Inbound webhooks over the HTTP runtime.** `POST /_appport/webhooks/inbound/:integrationId` was routed through the
  management router first, whose JSON parser consumed the body of an `application/json` delivery, so its signature
  could never verify. Inbound deliveries now bypass the management router, and the body is passed as the exact bytes.
- Development dependency `cross-spawn` (via `@appport/sdk` → `@appport/mcp` → `@modelcontextprotocol/sdk`) moved
  from 7.0.6 to 7.1.2 (`npm audit fix`, lockfile only), fixing the critical Windows command-injection advisories.

## 0.23.0

Additive. Released with `@appport/runtime` 0.22.0 and `create-appport` 0.1.35.

- **Model generation.** `streamGeneration(protocol, connection, request)` runs one generation over a resolved
  connection (provider, model, endpoint, credential): OpenAI chat completions (OpenAI and OpenAI-compatible servers) and
  Anthropic Messages, both streamed, with text deltas, tool calls returned as data, usage, cancellation by the caller's
  `AbortSignal` (a `"cancelled"` result with the text so far), a timeout, and failures as `IntelligenceGenerationError`
  with a `problem` code (`unavailable`, `credential_refused`, `provider_error`, `malformed`, `timeout`,
  `unknown_protocol`, `unsupported`) and any partial text. Secrets are scrubbed from error messages. It has no provider
  SDK and holds no state; Intelligence still only configures the selection, and the caller resolves the credential.
  The code moved here from FeltKit so that a standalone application runtime and a host that runs generations for its
  guests (AppBoundry `model@1`) use one implementation. Tests: `tests/generation.test.ts`.
- Development and test dependency `@feltdb/core` moved to `^0.26.0`; the full suite passes against it. The peer range
  (`>=0.16.1 <1.0.0`) is unchanged.

## 0.22.0

Additive. Released with `@appport/runtime` 0.21.0 and `create-appport` 0.1.34.

- **Renewable job leases.** `JobExecution.renewLease()` extends a running job's lease from now, so work that waits on
  other systems (a model, a provider, an AppBoundry action) can outlast one lease without being taken over and run a
  second time. It resolves `false` once the run no longer holds the job; `JobExecution.leaseExpiresAt` says when the
  current lease ends. A run settles (completed, retrying, failed, refused) with the version of its latest renewal, and a
  renewal still in flight when the handler returns is waited for, so it cannot turn a completion into a conflict.
  Tests: `tests/jobs-concurrency.test.ts` (outlasting a lease, a lapsed run taken over, a renewal racing the completion).

## 0.21.0

Additive (one behavior change in webhook replay, below). Released with `@appport/runtime` 0.20.0 (depends on
`^0.21.0`) and `create-appport` 0.1.33 (depends on `@appport/runtime` `^0.20.0`). Contract version 5.

- **Jobs that run as the application (service principal).** `createServices({ servicePrincipal: { principalId } })`.
  `enqueue({ ..., runAs: 'service' })` (capability `jobs.create.service`) and `schedules.create({ ..., runAs: 'service' })`
  (`schedules.create.service`) create work that runs as the service principal (subject `{ kind: 'service', id }`,
  `verified_by: 'service'`, `context.enqueued_by`), not as the enqueuer, so it survives the enqueuer's session.
  Creator-scoped jobs stay the default. The durable `principal` still records and attests the enqueuer; evidence rows
  carry `principalType: 'service'` and the new `enqueuedBy`. `JobExecution` gains `runAs` and `enqueuedBy`; `VerifiedPrincipal`
  gains `enqueuedBy`; `PrincipalVerification` gains `'service'`. `tx.queueJob` accepts a `jobs.create.service` context.
  Without `servicePrincipal`, service-run work is refused; `identify()` refuses the configured service principal id.
- **Clearer job refusals (FeltKit S12, Handoff J1).** A `DENIED` from AuthBoundry now names the decision's reason in its
  message (`AuthBoundry denied jobs.execute (no_session)`) and carries `details.principalId`. A refused run records
  `Job.refusal = { code, capability?, reason?, decisionId?, principalId, message, refusedAt }`. A handler error with
  `code: 'FORBIDDEN'` / `status: 403`, or the new `JobTerminalError`, fails the job at once instead of being retried.
- **Idempotent enqueue (Handoff J2).** `enqueue({ ..., idempotencyKey })`: same key and input → the original job; a
  different input → new failure code `CONFLICT` (409, reason `idempotency_conflict`). Concurrency-safe (deterministic id,
  conditional create). `tx.queueJob({ idempotencyKey })` fails the transaction on a repeated key.
- **Files: bytes, object storage, resumable uploads, quotas, lifecycle (docs/files.md).** `FileService.upload`, `download`,
  `createUploadUrl` / `confirmUpload`, `createDownloadUrl`, `beginUpload` / `uploadPart` / `createPartUploadUrl` /
  `uploadStatus` / `completeUpload` / `abortUpload`, `usage`, `sweep`. Default store `FeltDbObjectStore` (chunked, under the
  1 MiB request cap); `S3ObjectStore` for S3/R2/MinIO with SigV4 implemented in-package (`signAwsRequest`, `presignAwsUrl`,
  `verifyAwsSignature`, checked against AWS's published examples). Per-tenant quotas (`files: { quota }`) are enforced
  before writes (new failure code `QUOTA_EXCEEDED`, 413). `retainUntil` blocks deletion; `expiresAt` + `sweep` delete and
  release bytes. `File` gains `objectStore`, `status`, `uploadId`, `retainUntil`, `expiresAt`. Pending uploads are not served.
- **Intelligence: speech to text and embeddings with metering (docs/intelligence.md).** `modality: 'transcription' | 'embeddings'`
  on the configuration operations; `intelligence.transcribe`, `intelligence.embed`, `intelligence.usage.read`;
  `OpenAICompatibleProvider` built in, host adapters via `intelligenceProviders`; per-tenant usage records with cost from
  `intelligencePrices`. Catalog providers gain `modalities`.
- **Outbound HTTP connectors (docs/connectors.md).** `createServices({ connectors })`, `services.connectors.request` /
  `list` (`connectors.request`, `connectors.read`): allowlisted hosts, credential by reference, evidence. Shared outbound
  client `sendOutboundRequest`; `outboundDestinationPolicy` (defaults to `webhookDestinationPolicy`).
- **Notifications to non-users.** `notify({ contact: { email?, device?, name? }, ... })` (recipient `contact:<digest>`,
  attributes `recipientKind: 'contact'`); `PushNotificationChannel` + `PushTransport`; `EmailNotificationChannel` delivers
  to `contact.email` and its `address` option is now optional; `RecordingEmailTransport`, `RecordingPushTransport`.
- **Config import keeps a schedule's `runAs`** (`ConfigurationExportSchedule.runAs`). Schedules were already exported and
  imported since 0.10.
- **`credential.remove` (FeltKit S9a).** `ConfigurationService.removeCredential({ ref, provider?, kind?, name?, environment? })`:
  calls `SecretCustody.remove` inside the authorized effect, marks the secret metadata revoked (`secret.revoked`), optionally
  detaches the binding (`credential.detach`). `CUSTODY_READ_ONLY` when custody cannot remove.
- **`services.credentialBindings({ tenantId?, environment?, limit? })` (FeltKit S3b).** Counts-free, evidence-free host read of
  binding names and references.
- **Webhook deliveries per application (FeltKit S3a).** Deliveries carry `applicationId`; `health()` counts this application's
  deliveries (`webhookDeliveryScope: 'namespace'` restores the old count). Deliveries created before 0.21.0 are not counted
  in the default scope.
- **Behavior change: webhook replay keeps the owner (FeltKit S8).** `replayWebhookDelivery` no longer makes the replayer the
  delivery's principal (it records `replayedBy` / `replayedAt`) and refuses a `delivered` or `delivering` delivery
  (`INVALID_REQUEST`, reason `delivery_delivered`).
- **Capabilities:** `jobs.create.service`, `schedules.create.service`, `credential.remove`, `connectors.read`,
  `connectors.request`, `intelligence.transcribe`, `intelligence.embed`, `intelligence.usage.read` (manifest digest changes;
  conformance corpus `services-manifest-1` re-blessed). Discovery gains `connectors`.
- **Contract version 5:** collections `file_objects`, `file_object_chunks`, `file_uploads` (+ `file_uploads_by_status`),
  `file_usage`, `intelligence_usage`; fields listed in `SERVICES_CONTRACT_VERSION`'s comment.

## 0.20.0

Additive. Released with `@appport/runtime` 0.19.0 (depends on `^0.20.0`) and `create-appport` 0.1.32 (depends on
`@appport/runtime` `^0.19.0`). Development and test dependency `@feltdb/core` moves to `^0.21.0` → `^0.22.0`; the
peer range (`>=0.16.1 <1.0.0`) is unchanged.

- **Notification inbox paging (FRAME-GAP-08).** `NotificationService.inbox(tenantId, { recipient?, unread?, type?, limit?, cursor? }, principal)`
  returns `{ items, nextCursor? }`: one recipient's notifications (the caller's by default), newest first
  (`createdAt` descending, then `id` ascending, a total order: FeltDB breaks ties by record id ascending in every
  runtime, and a contract index can declare neither `id` nor a direction, so `id` descending could not be
  index-backed on a managed authority).
  - **Bounded, index-backed:** `FeltDbNotificationStore.pageByRecipient` reads `notifications_by_recipient`
    (`tenantId, recipient, createdAt`), or `notifications_by_recipient_type` with `type`; a page examines
    about `limit` records, never the recipient's history. Created on first use locally; on a remote database the
    contract declares them. Every storage page of a walk asks for the same limit, because a managed authority
    binds its cursor to the limit.
  - **Cursors** are opaque and bound to tenant, application, recipient, filters and `limit`: another recipient's,
    another query's, or a tampered cursor is refused (`NotificationValidationError: Invalid cursor`). `limit` is
    1–100 (default 50), integers only.
  - **`unread`** is checked on the records read (at most `NOTIFICATION_PAGE_EXAMINATION_LIMIT`, 1,000, per page):
    a page may be short, even empty, and still carry `nextCursor`.
- **`NotificationService.unreadCount(tenantId, { recipient?, type?, max? }, principal)`** returns
  `{ count, complete }` (`max` 1–500, default 100). FeltDB has no filtered count: it reads the recipient's
  timeline index, stopping at `max + 1` unread or `NOTIFICATION_UNREAD_EXAMINATION_LIMIT` (5,000) records;
  `complete: false` means a lower bound.
- **`NotificationService.markAllRead(tenantId, { type? }, principal)`** returns `{ marked, complete }`: marks the
  caller's unread notifications read in batches of 100, each with `markRead`'s version-checked write and
  `notification.read` audit, at most `NOTIFICATION_MARK_ALL_READ_LIMIT` (1,000) per call (`complete: false`:
  call again). Not atomic across notifications.
- **Authorization** as the existing operations: `inbox`/`unreadCount` as `list` (`notifications.read` with the
  `recipient` attribute; legacy scopes: another recipient needs `notifications.read:any`), `markAllRead` as
  `notifications.update` with the caller as `recipient` (legacy: `notifications.write`), once per call.
- **HTTP:** `GET /notifications/inbox`, `GET /notifications/unread-count`, `POST /notifications/read-all`.
- **Stores without the method:** `pageByRecipient` is optional on `NotificationStore`; without it the three
  methods refuse (`This notification store cannot page notifications by recipient`), never answer empty.
  `list` is unchanged.
- **Contract version 4:** `notifications_by_recipient` and `notifications_by_recipient_type`
  (`SERVICE_LOOKUP_INDEXES`). Additive; a promoted contract must add both indexes.
- **Exports:** `NotificationStore`, `NotificationRecipientQuery`, `NotificationRecipientPage`,
  `NotificationStoreCursorError`, `NOTIFICATIONS_BY_RECIPIENT_INDEX`, `NOTIFICATIONS_BY_RECIPIENT_TYPE_INDEX`,
  `NOTIFICATION_PAGE_EXAMINATION_LIMIT`, `NOTIFICATION_UNREAD_EXAMINATION_LIMIT`, `NOTIFICATION_MARK_ALL_READ_LIMIT`,
  and the option/result types `NotificationInboxOptions`, `NotificationUnreadCountOptions`, `NotificationUnreadCount`,
  `NotificationMarkAllReadOptions`, `NotificationMarkAllReadResult`.

## 0.19.0

Released with `@appport/runtime` 0.18.0 (depends on `^0.19.0`) and `create-appport` 0.1.31 (depends on
`@appport/runtime` `^0.18.0`).

- **Behavior change: jobs and schedules fail closed without an authorizer.** `createServices` used to
  run `enqueue`, `scheduleRecurring`, `retry`, `disableSchedule` and `executeJob` as `system` when no
  authorizer was configured. They now always go through the gateway (`AUTHORITY_UNAVAILABLE` without an
  authorizer, `UNAUTHENTICATED` without a principal), like every other service effect.
  - **Migration:** configure an `authorizer`, or opt in to the previous trusted local mode with
    `createServices({ trustedLocalJobs: true })` (local tools and single-user development only: any code
    holding the services can enqueue work for any tenant).
  - The config runtime `appport()` keeps its legacy jobs mode when no authority is configured, so
    `create-appport` scaffolds are unaffected.
- **`gateway.identify` refuses a host-supplied `credentialId`** (`DENIED`, `credential_claim_refused`).
  Credential-bound identities come only from API-key authentication, which binds the live credential so
  revocation and restrictions are re-checked on every effect.
- **Dependencies:** dev dependency `@appport/sdk` `^1.9.0` (pulls `@appport/authorization` 1.2.0,
  `@appport/core` 1.8.0, `@appport/server` 1.3.3, `@appport/mcp` 1.3.9 and the 1.0.16 transports).

## 0.18.0

- **`FileService.references(tenantId, storageKey, caller, { limit? })`** returns
  `{ storageKey, live, complete }`: which live files of this application name a storage key.
  - **Use:** the question a host asks before releasing a file's bytes. Several records may name the
    same bytes, and a deleted record keeps its key.
  - **Bounded lookup:** `FeltDbFileStore.findByStorageKey` reads the `storageKey` hash index (created
    on first use; `files_by_storage_key` in the contract), in pages. It never scans the tenant's files.
  - **Uncertainty is explicit:** `complete: false` means the answer is a lower bound (more live files
    than `limit`, 1–100, or more than `FILE_REFERENCE_EXAMINATION_LIMIT` records naming the key).
    A releasing caller must treat it as unknown.
  - **Authorization:** as `files.read` on the tenant's files (`owner: "*"`, with `storageKey` as an
    attribute).
  - **Stores without the method:** a store written before it (the method is optional on `FileStore`)
    is refused, never answered "no references".
- **Managed authority compatibility, verified on a real `feltdb-server`** (application-scoped,
  contract version 3; plan: `files_by_storage_key`, 1 record examined at 5,000 files).
  - Every page of a storage-key lookup asks for the same limit, because a managed authority binds
    its cursor to the limit (`INVALID_CURSOR`).
  - The store does not declare the index at runtime on a remote database; the contract declares it.
- **`FileService.list` no longer refuses above 1,000 files.** `FeltDbFileStore.list` reads in bounded
  pages instead of one unbounded `find`. Same signature, same results.
- **Contract version 3:** `files_by_storage_key` on `files.storageKey`
  (`SERVICE_LOOKUP_INDEXES`). Additive; a promoted contract must add the index.

## 0.17.0

Released with `@appport/runtime` 0.16.0 (depends on `^0.17.0`) and `create-appport` 0.1.29 (depends on
`@appport/runtime` `^0.16.0`). Additive; stores without the new optional methods keep their previous behavior.

- **Inbound event lifecycle.** Receiving is no longer processing: an attempt claims the event (`processing`, with a lease),
  and only a handler that completed marks it `processed`. A failed handler leaves it `failed` with its reason, and the next
  delivery runs it again; after `inboundMaxAttempts` (default 5) it is `dead` (poisoned), refused, audited and listed until an
  operator releases it. A crashed attempt is retried after its lease (`inboundLeaseMs`, default 60 s). Concurrent duplicates
  run the handler once (the second is `in_progress`, retryable). A non-JSON body is refused before anything is recorded.
  `InboundWebhookReplayStore` gains optional `claim`, `complete`, `fail`, `list` and `release`; a store without them keeps
  the previous single-step behavior.
- **Inbound integration management.** `listIntegrations`, `listInboundEvents`, `disableIntegration`,
  `rotateIntegrationCredential` and `retryInboundEvent`, with capabilities `webhooks.integrations.read`, `.remove`, `.rotate`
  and `webhooks.inbound.retry`, and management routes under `/_appport/webhooks/integrations`. `WebhookIntegrationStore`
  gains an optional compare-and-set `update`.

## 0.16.3

Released with `@appport/runtime` 0.15.3 (depends on `^0.16.3`) and `create-appport` 0.1.28 (depends on
`@appport/runtime` `^0.15.3`). Additive; no API changes.

- **AppPort-to-AppPort webhooks.** Outbound deliveries signed only the body and sent no timestamp, while inbound
  `receiveWebhook` requires `x-appport-timestamp` and a signature over `<timestamp>.<body>`, so one AppPort
  application's delivery to another's inbound endpoint was always refused (400). Each delivery attempt now also sends
  `X-AppPort-Timestamp` and `X-AppPort-Signature-V2` (HMAC over `<timestamp>.<body>`); inbound verifies
  `x-appport-signature-v2` when present, else `x-appport-signature`. `X-AppPort-Signature` (HMAC over the body) is
  unchanged for existing consumers.

## 0.16.2

Released with `@appport/runtime` 0.15.2 (depends on `^0.16.2`) and `create-appport` 0.1.27 (depends on
`@appport/runtime` `^0.15.2`). Bug fixes to jobs; no API changes. Dev dependency `@appport/sdk` moves to `^1.8.1`
(with `@appport/server` 1.3.2, `@appport/protocol` stays 1.5.0); the published package's dependencies are unchanged.

- **One job per schedule tick.** `processRecurringSchedules` created the job before advancing the schedule, so concurrent
  processors each created one. The job id is now derived from the schedule and the tick, and created only when absent;
  processors, and a retry after a crash between the job and the schedule's advance, converge on one job. The schedule is
  advanced in its own tenant.
- **No success after a lost claim.** `completeJob` ignored its version-checked update and always recorded success. A
  worker whose claim was lost now records `job.completion_conflict` and reports `false`.
- **No cross-tenant update.** `FeltDbJobStore.updateJob` checks the tenant before applying the update.

## 0.16.1

Released with `@appport/runtime` 0.15.1 (depends on `^0.16.1`) and `create-appport` 0.1.26 (depends on
`@appport/runtime` `^0.15.1`). Documentation only: `docs/intelligence.md` and the `IntelligenceRuntimeConfiguration`
doc comment now name the actual model executor (FeltKit's ModelHost) and owners, and drop the FX/Chip/Attn ownership
claims. No code or API changes.

## 0.16.0 — prepared, not published

Released with `@appport/runtime` 0.15.0 (depends on `^0.16.0`) and `create-appport` 0.1.25 (depends on
`@appport/runtime` `^0.15.0`). Additive. **Requires `@appport/protocol` `^1.5.0`** (was `^1.0.3`): the package now
imports the Agent Feedback Protocol primitives at runtime, so it cannot be installed beside an older protocol.
Publish after `@appport/protocol` 1.5.0 and `@appport/sdk` 1.7.0.

**Durable agent feedback.** `FeltDbFeedbackStore` implements the `FeedbackStore` contract of `@appport/sdk` 1.7.0 on
FeltDB, for providers built with `createFeedbackProvider`. See [docs/feedback-store.md](docs/feedback-store.md).

- `FeltDbFeedbackStore(db, { tenantId })`: `findSubmission`, `create`, `get`, `replace` (the SDK contract) and
  `list()` (the provider's queue, heads only).
- `feedbackStoreContract()`: the FeltDB application-contract entries it writes (`feedback_records`,
  `feedback_submissions`, `feedback_updates`, each tenant-indexed), to compose with `servicesContract(...)`.
- `FeedbackStoreIntegrityError`, `FeedbackStoreRejectedError`; types `FeltDbFeedbackStoreOptions`,
  `FeedbackStoreContract`, `FeedbackStoreRecord`, `FeedbackSummary`.
- Durable before acknowledgement; idempotency key and record in one transaction; append-only history with
  compare-and-set heads; every read re-verified against digests and history.
- `@appport/sdk` `^1.7.0` is a dev dependency (tests run the real provider and consumer); it is not a runtime dependency.
- Example: `examples/feedback-store/example.mjs`.

## 0.15.0 — prepared, not published

Released with `@appport/runtime` 0.14.0 (re-exports this package; depends on `^0.15.0`) and
`create-appport` 0.1.24 (depends on `@appport/runtime` `^0.14.0`). Additive: no export, option or
default changes for a host that registers no extensions. `@feltdb/core` stays a peer dependency
(`>=0.16.1 <1.0.0`); this release is built and tested against `@feltdb/core` 0.21.0 (the dev
dependency moves from a 0.18.0 install to `^0.21.0`), the version FeltKit requires. Everything else
since 0.14.0 is the management extension work below.

**Management extensions.** Another AppPort package can add management pages, navigation entries,
JSON routes, and the capabilities they need to a Services host. It uses the host's FeltDB instance,
authentication adapter, gateway (AuthBoundry decision and effect evidence), and UI shell, and none of
its own. See [docs/extensions.md](docs/extensions.md).

- `defineServicesExtension`, `defineServicesExtensions`, `ServicesExtensionError`, and the types
  `ServicesExtension`, `ServicesExtensionCapability`, `ServicesExtensionPage`,
  `ServicesExtensionContext`, `RegisteredServicesExtension`.
- `createServices({ extensions })` validates and binds extensions; `services.extensions` and
  `services.capabilities` (built-in manifest followed by extension capabilities).
- `ServiceGateway` accepts `extensionCapabilities` and has `capability(name)`.
- `createManagementRouter({ extensions })` mounts extension routes at `/v1/extensions/<id>` and pages
  at their routes, each page gated on every capability it declares. It refuses extensions bound to
  another Services instance.
- `createUiContribution`, `createUiPages`, and `createUiDiscoveryDocument` accept `{ extensions }`.
- No change without extensions: the manifest is the same object and the UI contribution is
  identical.
- Rules the host enforces:
  - extension routes refuse a request without a host identity (`401`) before any handler runs;
  - the router mounts only registrations `createServices` returned;
  - declarations are copied once, then validated, then frozen;
  - extension ids may not take built-in capability namespaces, and capabilities may not use built-in
    resource types;
  - page ids may not take built-in ones, and page routes are unique;
  - descriptions are required;
  - renderer scripts may not contain `<script` or `<!--`;
  - the shell dispatches only to its own page renderers (`hasOwnProperty`);
  - `docs/extensions.md` ships in the package.
- Viewing an extension page is gated but not recorded as effect evidence, the same as the built-in
  `/api-keys` page; the page's operations are recorded. Restricted API keys are refused every
  extension capability (fail closed).

Release-note correction: the headings below said "unreleased" when they shipped. Checked against
the npm tarballs: the 0.11.0 notes first shipped in 0.12.0 (0.11.0 was never published), the 0.13.0
notes in 0.13.0, and the 0.13.1 notes in 0.14.0 (published 0.14.0 is byte-identical to the
`dist/src` built from its release commit).

## 0.14.0 — 2026-11-03 (prepared as 0.13.1)

**Transactional effects are contract-safe.** `tx.queueJob` and `tx.queueWebhookDeliveries` (the
transaction context of `services.transaction()`) wrote audit fields that `servicesContract` did not
declare: `job_audit_events.jobType` and `webhook_audit_events.eventType`. On a FeltDB that enforces
the composed contract (FeltDB 0.18 state contracts, Managed FeltDB), every such transaction was
refused (`record contains an unknown field jobType`). The job or deliveries, the audit record, the
authority evidence, and the caller's own operations were refused with it, so nothing partial was
ever written, but the effect could not be created in the caller's transaction at all. Hosts (FeltKit's
after-commit outbox) had to create jobs and webhook deliveries outside the transaction that records
them done.

- **Declared.** `job_audit_events.jobType` and `webhook_audit_events.eventType` are declared, and
  the stored-record types say so (`JobAuditEvent.jobType`, `WebhookAuditEvent.eventType`,
  `'webhook.event.emitted'`). `SERVICES_CONTRACT_VERSION` is 2: a host that promoted the services'
  declarations to a FeltDB authority composes them again and evolves its contract. The change is
  additive: records written before stay valid.
- **One identity per audit record.** The transaction context keyed each audit record under one random
  id and wrote another in its `id` field. FeltDB keeps the key as the record's id, so the second was
  discarded, and nothing read it. No lookup, deduplication or recovery depended on it. The record is
  now keyed by its own id, as every audit store writes it. The webhook audit record also carries
  `principalId`, as every other audit record does.
- **The contract test covers the transaction context.** The exerciser that drives every write path for
  `servicesContract` now calls `tx.queueJob`, `tx.queueWebhookDeliveries` and `tx.queueNotification`.
  Without the two declarations, it fails naming both fields.
- **Proven on an enforcing FeltDB.** `tests/transactional-contract.test.ts` runs on a persisted
  FeltDB with the composed contract installed:
  - a job, or webhook deliveries, commit with their audit record, their evidence and the caller's
    outbox completion;
  - a refused audit record (the 0.13.0 declarations), a refused job field, or a stale caller
    precondition leaves no record at all;
  - after a restart, the effect is there once, and a stale completion cannot create it again;
  - the non-transactional paths are unchanged.
- **Not in scope.** This makes creating a job or delivery atomic with the caller's records. It doesn't
  make delivery to an external system exactly once: a worker can still deliver and crash before
  recording it.
- **Development dependency.** `@feltdb/core` 0.18.0 for the tests (state contracts). The peer
  range is unchanged.

| Package | From | To | Change |
| --- | --- | --- | --- |
| `@appport/services` | 0.13.0 | 0.13.1 | transactional effects contract-safe; `SERVICES_CONTRACT_VERSION` 2 |
| `@appport/runtime` | 0.12.0 | 0.12.1 | `@appport/services` `^0.13.1` |
| `create-appport` | 0.1.21 | 0.1.22 | `@appport/runtime` `^0.12.1` |

## 0.13.0 — 2026-11-02

**E-mail notifications.** `EmailNotificationChannel` delivers a notification by e-mail, and
`createServices({ notificationChannels })` registers host channels beside the in-app inbox (which
stays the default). Its transport is Mailerport's `send()`: pass `createMailPort()` from
`mailerport` as it is (this package does not depend on it). The host maps a recipient (a
principal id) to an address with `address()`, and may `render()` the message at delivery, so what a
message carries, such as a signed link, is never stored in the notification. No address fails the
delivery without retry; a transport error is retried like any channel failure. The delivery's
idempotency key is passed to the transport.

| Package | From | To | Change |
| --- | --- | --- | --- |
| `@appport/services` | 0.12.0 | 0.13.0 | `EmailNotificationChannel`, `notificationChannels` |
| `@appport/runtime` | 0.11.0 | 0.12.0 | `@appport/services` `^0.13.0` |
| `create-appport` | 0.1.20 | 0.1.21 | `@appport/runtime` `^0.12.0` |

## 0.12.0 — 2026-11-02 (prepared as 0.11.0)

**`@feltdb/core` is a peer dependency** (`>=0.16.1 <1.0.0`; was the exact dependency 0.16.1). Services
always ran on the host's FeltDB instance (`createServices({ db })`) and matches FeltDB's errors by
class, so it needs the host's one copy. As an exact dependency it pulled its own copy whenever the
host was on another release, and hosts had to override it (FeltKit did, in every app). Now npm installs
the host's copy only, the latest 0.x by default, and no override is needed. Tested against
`@feltdb/core` 0.17.1 (357 tests). No AppPort API changed.

| Package | From | To | Change |
| --- | --- | --- | --- |
| `@appport/services` | 0.10.0 | 0.11.0 | `@feltdb/core` exact 0.16.1 → peer `>=0.16.1 <1.0.0` |
| `@appport/runtime` | 0.9.0 | 0.10.0 | `@appport/services` `^0.11.0` |
| `create-appport` | 0.1.18 | 0.1.19 | `@appport/runtime` `^0.10.0` |

## 0.10.0 — 2026-11-02

Moves to `@feltdb/core` 0.16.1 (was 0.15.0). No AppPort API changed.

The packaged management pages move to the Boundry design foundation 0.6.0 (was Stack UI 0.3.0): they
carry the Boundry family (the AppPort accent, "A Boundry product", and the other Boundry products in
the navigation, apart from this host's own pages), and the shell offers System, Light or Dark for the
open page. The choice is never stored; the pages still keep nothing in the browser.

The services recognize FeltDB's errors by class (`ConditionalConflictError`), so they must run on
the same `@feltdb/core` copy as the host that opens the FeltDB instance and passes it to
`createServices({ db })`. Hosts that need FeltDB 0.16.1 (Managed FeltDB clients that stay correct
across contract promotions: `REVISION_NOT_ACTIVE`) could not use the services without loading a
second FeltDB copy, whose errors these checks never match. FeltKit worked around it with an npm
`overrides` entry; a library depending on the services cannot.

### Changed

- **`@feltdb/core` 0.16.1.** Includes FeltDB 0.16: state requests run only under an application
  environment's active contract, and a running remote client recovers from a promotion
  (`REVISION_NOT_ACTIVE`, nothing applied) instead of failing until restarted; bounded queries
  without `orderBy` and `collection.find()` behave the same against `feltdb-server` as embedded.

### Released with it

| Package | Was | Now | Dependency |
| --- | --- | --- | --- |
| `@appport/services` | 0.9.1 | 0.10.0 | `@feltdb/core` 0.15.0 → 0.16.1 |
| `@appport/runtime` | 0.8.1 | 0.9.0 | `@appport/services` `^0.9.1` → `^0.10.0` |
| `create-appport` | 0.1.17 | 0.1.18 | `@appport/runtime` `^0.8.1` → `^0.9.0` |

## 0.9.1

0.9.0's fragment declared every collection but no indexes, so on Managed FeltDB every
service's tenant-scoped read was refused (`INDEX_UNAVAILABLE`: an application-scoped
authority answers a query filtered on `tenantId` only through a schema-declared equality
index). Found running FeltKit's starter, with every service enabled, on Managed FeltDB.
Additive: a host republishes its contract with the new indexes.

### Fixed

- **`servicesContract(...)` carries an index per collection**: `<collection>_by_tenant` on
  `["tenantId"]`, in the same order as the collections. New exports `SERVICE_INDEXES` and
  `ServicesContractIndex`. A test encodes FeltDB's rule: every tenant-scoped collection has an
  equality index on its scope field, on declared fields only.

## 0.9.0 — 2026-10-29

The services declare what they store, so a host can run them on Managed FeltDB. An
application-scoped FeltDB authority stores only what its promoted contract declares, and the
services' collections and fields were internal: hosts could not declare them (FeltKit refused
to deploy an application with services to Managed FeltDB). Additive: nothing about how records
are stored changed.

### Added

- **`servicesContract(names | 'all')`**, `SERVICE_COLLECTIONS`, `SERVICE_REQUIREMENTS`,
  `SERVICE_NAMES`, `SERVICES_CONTRACT_VERSION` and the types `ServiceName`,
  `ServicesContractCollection`, `ServicesContractField`, `ServicesContractFragment`
  (`src/contract/services-contract.ts`, [docs/contract.md](docs/contract.md)): FeltDB
  application-contract entries for every collection the services store, each declared once,
  composed deterministically (name order, each collection once, dependencies included:
  `schedules` brings `jobs`; every service brings `service_effect_evidence`).
- `ApiKeyPrefixRecord` (the `api_key_prefixes` record) is exported.

### Tests

- `tests/services-contract.test.ts` drives every write path of each service on a fresh FeltDB
  instance and checks every committed record against the declarations (collection, field,
  and a value FeltDB accepts for the declared type), that every declared collection is
  written, and that each declaration is exactly the TypeScript type of the record its store
  writes (`tests/support/stored-records.ts`, read with the TypeScript compiler).

### Released with it

| Package | Was | Now | Dependency |
| --- | --- | --- | --- |
| `@appport/services` | 0.8.0 | 0.9.0 | |
| `@appport/runtime` | 0.7.0 | 0.8.0 | `@appport/services` ^0.9.0 |
| `create-appport` | 0.1.15 | 0.1.16 | `@appport/runtime` ^0.8.0 |

## 0.8.0 — published

The credential custody **write path**. A user had pasted a real API key into a "credential reference" field because no screen accepted a key. Services now owns how a key is collected (authorized, audited, versioned, never echoed or persisted), while the host keeps owning where the material lives. Everything is additive: a host that passes a `ScopedSecretsResolver` behaves exactly as in 0.7.0.

### Added

- **`SecretCustody`** (`src/secrets/protocol.ts`, exported): a `ScopedSecretsResolver` with `store({ reference, value, context }) → { version, storedAt }`, `status({ reference, context }) → { state: 'set' | 'missing' | 'revoked', version?, updatedAt?, location?, writable }` and optional `remove`. **`isSecretCustody(x)`** (has `withSecret`, `store`, `status`). Types `SecretAccessContext` (= `SecretResolutionContext`), `SecretCustodyWriteResult`, `SecretCustodyStatus`. `createServices({ credentials })` (and `appport()`, `startManagementHost()`) accept either.
- **`credential.store`** (consequential, resource `credential`): `{ ref, value, provider?, kind?, name?, environment? }` → `{ ref, version, storedAt, binding? }`. Validates first (a `credential-ref:` value, an empty value, a value over 64 KiB, a raw key in `ref` are refused without repeating them); authorizes through the gateway; authorizes the optional `name` binding (`credential.attach` / `credential.rotate`) before the value is stored; asks custody for `status` and refuses `writable: false`; calls `store` once with `authorizationRef` = the decision id; writes value-free `Secrets` / `SecretVersions` / `SecretAuditEvents` metadata (`FeltDbSecretMetadataStore`, in `src/storage/secrets.ts`); evidence records `credentialRef` and the new `credentialVersion` only.
- **`credential.status`** (observation, resource `credential`): `{ ref }` or `{ refs }` → `[{ ref, state, version?, updatedAt?, location?, writable }]`, one authorization per reference.
- Both are in `SERVICE_CAPABILITY_MANIFEST`, `invoke()`, the discovery catalog (`credentials` operations `store`, `status`; dependency `SecretCustody`), `docs/capabilities.json`, and the Secrets surface's capabilities. The `services-manifest-1` conformance corpus was re-blessed (digest changed).
- **Routes:** `POST /v1/configuration/credentials` (201) and `GET /v1/configuration/credentials/status?ref=…`, on `createConfigurationRouter` and therefore `createManagementRouter`.
- **Secrets page:** bindings now show their reference and value status (Set with version and location, Missing, Revoked, Unknown) and a masked **Set value** form (`type="password"`, `autocomplete="new-password"`) that posts to `credential.store`; the value is cleared after every submit and never rendered back. A row's **Set value** prefills its reference and name.
- **`ServiceFailureCode` `CUSTODY_READ_ONLY`** (HTTP 409) with an actionable message: no custody, a resolver-only custody, or a reference the custody reports as not writable (for example "This environment's credential comes from the host (environment variable FELTKIT_CREDENTIAL_X) and cannot be changed here; set it there.").
- **`health()` with a `SecretCustody`** asks `status` for every counted binding: `services.configuration.bindings` (name, environment, state; never a value or reference), `counts.missingMaterial`, `attention.missingCredentialMaterial`, reason `missing_material`. Without a `SecretCustody` the health shape is unchanged.

### Security

- Errors leaving `credential.store` are redacted defensively: a message, stack or detail that contains the value is replaced (the code is kept), and a host custody's own error text is never passed through on the write path.
- `createManagementRouter` and `configurationErrorHandler` no longer echo a JSON parse error message: Node's parser quotes the body, which could be a credential.
- `tests/credential-custody.test.ts` proves the value is in no FeltDB operation, row, audit log or state file, no evidence, no audit or version row, no error, no configuration export, no `health()` result, no log output, no AuthBoundry request, and no management page or JSON response.

### Released with it

| Package | Was | Now | Dependency |
| --- | --- | --- | --- |
| `@appport/services` | 0.7.0 | 0.8.0 | |
| `@appport/runtime` | 0.6.0 | 0.7.0 | `@appport/services` `^0.7.0` → `^0.8.0` |
| `create-appport` | 0.1.14 | 0.1.15 | `@appport/runtime` `^0.6.0` → `^0.7.0` |

## 0.7.0 — unreleased (prepared, not published)

Moves to `@feltdb/core` 0.15.0 (was 0.13.0). No AppPort API changed.

### Changed

- **A local state directory is now exclusive by default.** FeltDB 0.15 makes `createServices({ mode: 'local', path })` take `owner.lock` in the directory; a second *process* opening it is refused with `LocalStateLockedError` (`STATE_LOCKED`). Handles in one process share the lock. A host that runs an API server and a worker over one directory must pass `access: 'shared'` (it is part of `CreateServicesOptions` through `FeltDBOptions`; commits stay atomic and serialized). `examples/invoice-app` does this for both processes. A lock left by a dead process on this host is recovered automatically.
- Includes FeltDB 0.14–0.15 fixes: a committed transaction now notifies live subscribers on the local file and memory runtimes, and `collection.refresh({ strict })`.

### Available, not yet used by AppPort Services

- `db.storeContent` / `db.acquireContent` (SHA-256 content-addressed bytes, local file and server runtimes). `FileService` stays metadata-only (`storageKey`); content storage is a candidate for a later release.
- Durable agent executions (`findAgentExecution`, `cancelAgentExecution`) and paged `listTasks` / `listHandoffs` in agent state: not relevant to these services.

### Released with it

| Package | Was | Now | Dependency |
| --- | --- | --- | --- |
| `@appport/services` | 0.6.0 | 0.7.0 | `@feltdb/core` 0.13.0 → 0.15.0 |
| `@appport/runtime` | 0.5.0 | 0.6.0 | `@appport/services` `^0.6.0` → `^0.7.0` |
| `create-appport` | 0.1.13 | 0.1.14 | `@appport/runtime` `^0.5.0` → `^0.6.0` |

## 0.6.0

Consumer APIs requested by FeltKit. Everything is additive; no existing API changed behaviour. `@appport/runtime` and `create-appport` are released with it.

### Added

- **`services.db`, `services.usesInstance(db)`, `services.ownsDb`.** A public, read-only way to see which FeltDB instance `createServices()` runs on, including a host-supplied local, memory, or remote instance (`createServices({ db })`). `usesInstance` compares identity. The test-only `_getDb` is kept and deprecated.
- **`services.evidence.findByRunId(runId, { limit?, tenantId? })`.** Bounded lookup (default 100, max 1000; `truncated` flag) of the effect evidence recorded under a run id, served by a hash index on `runId` (`run_idx`, added to `appport.flow`'s `ServiceEffectEvidence`). Returns typed records with `state: 'started' | 'completed' | 'failed'` and an aggregate state (`'none'` when nothing was recorded). Types: `EffectEvidenceReader`, `EffectEvidenceLookup`, `EffectEvidenceRecord`, `EffectEvidenceState`, `EffectEvidenceLookupOptions`.
- **`services.health({ tenantId?, countLimit? })`.** Per-service `ok | degraded | unconfigured | disabled` with reasons and counts (failed/retrying/pending webhook deliveries, disabled endpoints, failed jobs, failed notifications and deliveries, missing required secrets, legacy raw secret values, intelligence selections missing a credential), plus a flat `attention` summary. Every count is a bounded, paged query (default limit 1000, max 10000; capped counts are listed). Type: `AppPortServicesHealth` and per-service types. New option `createServices({ configurationDeclarations })` feeds the missing-required check.
- **`webhooks.deliveries.read` capability** (observation, resource `webhook_delivery`, attributes `endpointId`, `status`). `WebhookService.readWebhookDeliveries(query, principal)` (bounded: default 50, max 200; filter by endpoint and status) and `readWebhookDelivery({ id }, principal)`; `invoke('webhooks.deliveries.read', ...)`; management routes `GET /_appport/webhooks/deliveries` and `GET /_appport/webhooks/deliveries/:id`. `webhooks.read` is unchanged and still covers endpoints only. The `services-manifest-1` conformance corpus was re-blessed for the new manifest entry (digest changed).
- **`services.configuration.export({ principal, environment? })` / `import(document, { principal, dryRun?, overwrite?, environment? })`.** A versioned JSON document (`format: 'appport.configuration-export'`, `formatVersion: 1`) of variables, credential binding names and references, active webhook endpoints (signing credential reference only) and enabled schedules. Import returns a plan/report of create/update/unchanged/conflict/missing/skip items and the credential bindings the target must attach; it never creates credential bindings and refuses any secret value. Every read and write goes through its existing capability.
- **`createManagementRouter({ basePath })`.** Prefixes every request and navigation link the packaged pages make (a path or an http(s) origin). Default `''` keeps the previous behaviour.
- **`VERSION`** exported from the main entry, read from the package's own `package.json` so it cannot drift, and **`@appport/services/package.json`** in the `exports` map.

### Released with it

| Package | Was | Now | Dependency |
| --- | --- | --- | --- |
| `@appport/services` | 0.5.0 | 0.6.0 | |
| `@appport/runtime` | 0.4.9 | 0.5.0 | `@appport/services` `^0.4.9` → `^0.6.0` |
| `create-appport` | 0.1.12 | 0.1.13 | `@appport/runtime` `^0.4.9` → `^0.5.0` |

### Fixed

- **`npx create-appport` installed services 0.4.x.** The published `@appport/runtime` 0.4.9 declared `@appport/services@^0.4.9`, which on 0.x accepts no 0.5.x, so 0.5.0 never reached a scaffolded project. The runtime and the scaffolder now move with every services release: `npm run release:bump -- <patch|minor|major>` bumps all three and their ranges (runtime by the same increment as services, create-appport by a patch), and `npm run check:versions`, run first by `npm test` and by `scripts/publish-packages.sh`, refuses a range that does not accept the version in this repository. The scaffolder writes the runtime range from its own `package.json` instead of a hard-coded copy.
