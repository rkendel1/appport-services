# The integration contract

One contract for reaching an external service through AppPort: how a provider is identified, connected, discovered,
authorized, invoked, observed and revoked, for every consumer: a deterministic application, an agent (EVE) or a host
surface. This document does not define a new interface. It names, for each element, the existing AppPort and AppPort
Services symbol that already owns it, says what is tested, and lists what is missing.

**Ownership.** The contract is AppPort's. `@appport/protocol`, `@appport/core`, `@appport/authorization` and
`@appport/testing` define it (types, schemas, validators, conformance). AppPort Services is the host that enforces it
(registry, connection lifecycle, custody, gateway, evidence, inbound events). Each provider package
(`providers/*`) is an adapter. AuthBoundry is the only policy decider. EVE and every other consumer are callers. None
of them holds authority by having discovered, installed or connected something.

**Version.** The provider side is `appport.provider/2` (`PROVIDER_CONTRACT_V2`, `@appport/core` `provider-contract.ts`).
A definition without `contract` is `appport.provider/1`. `providerContract()` refuses a contract the host does not
know, which is the version negotiation a host performs before it uses a definition. The capability side is the
AppPort manifest (`appport/1`, `@appport/protocol` `manifest.ts`) with `compareManifests` (`compatibility.ts`) to
classify a change as breaking or non-breaking.

## Elements

| Element | Owner and symbol | Status |
|---|---|---|
| Provider identity and version | `ProviderDefinition.id`, `.version`, `.contract` (`@appport/core` `providers.ts`); `describeProvider` (Services `src/integrations/registry.ts`) | Implemented, tested (I1) |
| Connection identity, ownership, lifecycle, status | `IntegrationConnection` (`src/integrations/models.ts`), owner `application` or `{ person }` (`ConnectionOwner`), states and transitions `src/integrations/lifecycle.ts` (default deny: only `connected`/`active` are usable) | Implemented, tested (I5; `integration-host.test.ts`) |
| Credential references only | `credentialRef` on the connection; custody behind `CredentialCustody`; `ProviderConnection.fetch` attaches the credential, `secret()` refused unless the strategy declares `rawCredential` (`bindProviderConnection`) | Implemented, tested (`credential-custody.test.ts`, I7 checks no credential in evidence) |
| User and organization identity | `VerifiedPrincipal` (`principalId`, `principalType`, `tenantId`, `delegationId`, `runId`), minted only by authentication paths (`src/authority/principal.ts`) | Implemented. A shared person identity across applications is not: see gaps |
| Capability identity, version, discovery metadata | `CapabilityDefinition` (`@appport/core` `capability.ts`): `name`, `version`, `effect`, `authority`, schemas; provider capabilities listed by `integrations.providers.read` with JSON Schema input/output | Implemented, tested (I1) |
| Typed schemas | `@appport/schema` (`s`, `toSchema`, `toJSONSchema`, `fromJSONSchema`); input validated before a handler runs | Implemented, tested (provider `providerConformance` "schemas") |
| Scopes, grants, delegation, consent | OAuth scopes per strategy and per capability (`capabilityScopes`), checked before a request (`scope_not_granted`); grants and delegations are AuthBoundry's (`/_authboundry/authorize/check`, `delegate`/`revoke_delegation`); Services sends `delegation_id` with every decision; `@appport/authorization` `delegation.ts` | Implemented, tested (I4, I6b; `google-calendar-host.test.ts` least privilege). Consent is a delegation; no separate consent record |
| Authorization context at invocation | `ServiceGateway.execute` asks the `ServiceAuthorizer` (production: AuthBoundry) for every call, with subject, tenant, capability, resource (`integration_connection`, owner, provider, scopes, credential reference); a person's connection is used only by that person or their job (`assertOwnerUse`) before any decision | Implemented, tested (I2, I3, I4, I6) |
| Read, write, subscribe | `effect: "observation" \| "consequential"`; subscriptions `integrations.subscriptions.*` and provider sync (`src/integrations/sync.ts`) | Implemented, tested (I1 effect; `google-calendar-sync.test.ts`, `microsoft-calendar-host.test.ts`) |
| Inbound events with verification | `ProviderWebhooks.verify` / `normalize` (`provider-contract.ts`), refusal reasons `missing_header \| bad_signature \| stale_timestamp \| malformed`; host replay protection and durable inbound record (`src/integrations/inbound-events.ts`) | Implemented, tested (I10; `provider-webhook-verifiers.test.ts`) |
| Execution identity, correlation, idempotency | Caller and run: `VerifiedPrincipal.runId` → effect evidence `findByRunId` (`src/authority/evidence.ts`); invocation context `correlationId` (`@appport/protocol` `invocation.ts`, header `x-appport-correlation`); `ProviderIdempotency` + `IDEMPOTENCY_KEY_REQUIRED` (`providers.ts`) | Implemented, tested (I7, I8). Correlation across separate evidence stores is not enforced: see gaps |
| Pagination, rate limits, retries, timeouts, partial failure | `provider-pagination.ts`; `ProviderError` `retryable`, `retryAfterMs`, `status`; capability `timeoutMs`; consequential calls are never retried after an unknown outcome (`EFFECT_OUTCOME_UNKNOWN`) | Implemented, tested in providers' own suites (throttling in `microsoft-calendar-host.test.ts`) |
| Provenance and evidence | Effect evidence rows `started → completed \| failed` with decision id (`src/authority/evidence.ts`); provider call records with `outcome: succeeded \| failed \| unknown` and settlement that never rewrites the outcome (`ExternalCallRecord`, `src/integrations/store.ts`); AppPort `appport.evidence.invocation/1` | Implemented, tested (I7, I9) |
| No success on acceptance | `runEffectful` records `started` before the effect; a lost answer is `unknown`, not `succeeded`; `verifyExternalCall` settles it later | Implemented, tested (I9: a failed effect is `failed`, a lost answer `unknown`) |
| Revocation and stale discovery | Connection `revoked` (custody removed, provider revocation RFC 7009 where supported); `disabled`; AuthBoundry grant withdrawal and `revoke_delegation`; discovery is data, so a caller holding an earlier listing is decided again at the call | Implemented, tested (I4, I5, I6b) |
| Normalized errors | `ProviderError` / `providerError` (`provider-contract.ts`), host `ServiceAuthorityError` codes (`DENIED`, `NOT_FOUND`, `CONFLICT`, ...) with `details.reason`, and `failureDetails` for a failure that the capability declares; the text of any other is never passed through | Implemented, tested |
| Version negotiation | `providerContract()` (provider), `compareManifests` (capabilities), integration version constraints (`satisfiesVersionConstraint`, `integration.ts`) | Implemented, tested in AppPort |
| Provider conformance | `providerConformance` (`@appport/testing/providers`): setup, schemas, declarations, effect order, raw credential, webhooks; host-level invariants: `tests/support/integration-contract.ts` (this document's I1–I10) | Implemented, tested (each provider's `test/`; I1–I10 for Google and Microsoft Calendar) |

## Invariants and the tests that hold them

`tests/support/integration-contract.ts` is the host-level conformance harness. A provider fixture supplies the provider
definition, how to connect an account, a read and a consequential capability, and a simulator. The harness registers
these tests against the real integration host:

| Test | Invariant |
|---|---|
| I1 | A provider and its capabilities are discoverable with identity, version, effect and typed schemas. |
| I2 | Discovery is not authority: listing the provider and holding a connection id without a grant is refused before any request. |
| I3 | An authorized call succeeds, with one AuthBoundry decision at the call, for the current identity. |
| I4 | Stale discovery cannot bypass authorization: after the grant is withdrawn, the same caller with the same listing and connection id is refused. |
| I5 | A revoked or disabled connection is refused before any request; enabling restores a disabled one. |
| I6 | An agent is a caller like any other: a grant, the discovery and a person's connection id do not let it use that person's account (refused before any decision). |
| I6b | A revoked delegation refuses its holder at the next call. |
| I7 | A call made under a run id is found by it in the effect evidence, attributed to its caller, with no credential in it. |
| I8 | The same consequential call with the same idempotency key has one effect at the provider and the same answer. |
| I9 | A failed effect is recorded `failed`, a lost answer `unknown`; neither is `succeeded`. |
| I10 | A verified inbound delivery is accepted once; a replay and a forged delivery are refused. |

Run: `npm run build && node --test --test-concurrency=1 dist/tests/integration-contract.test.js dist/tests/integration-contract-microsoft.test.js`.

**Stand-ins.** These tests use each provider package's simulator (Google, Microsoft Graph/Entra) over loopback HTTP and
`TestAuthority` in place of AuthBoundry (the same `ServiceAuthorizer` interface). They prove the host and the provider
compose correctly under the behaviour the simulators model. They are not evidence against the real Google or Microsoft
services or a running AuthBoundry.

## Consumers

A deterministic application and EVE use the same capability through the same host: `services.invoke(<provider>.<op>,
{ connectionId, input, idempotencyKey }, { principal })` in process, or the AppPort capability endpoint the host
publishes. The principal's type grants nothing (I6). EVE's own capability path (org-agent `feltkit/apps.ts`) still reads
`eve-capabilities/1`. The adapter that lets it read an AppPort manifest instead is org-agent's, and EVE is not needed for
registration, discovery or invocation here.

## Gaps (not implemented)

- **Acting for a person.** An agent cannot use a person's connection on their behalf. There is no shared person
  identity across applications and no delegation from a person to an agent that the host honours for person-owned
  connections. Today only the person, or a job they enqueued, may (`assertOwnerUse`).
- **One connection host.** FeltKit and AppPort Services both implement connection custody (RFC 0001 versus decision
  D-1). Only FeltKit's is used by an application today. The FeltKit migration to this host is not done.
- **Cross-store correlation.** The effect evidence (`runId`), provider call records, AppPort invocation evidence and
  AuthBoundry decision records have no enforced shared correlation id. `correlationId` is optional.
- **Signed receipts.** The authorization receipt is unsigned (spec §9.2.1).
- **Separate consent record.** Consent is represented as an AuthBoundry delegation.
- **Real-provider evidence.** No provider has been exercised against the real service in a recorded run. Stripe has
  an opt-in test-mode suite (`APPPORT_STRIPE_TEST_MODE=1` plus a test key), which has not been run.
- **Host surfaces.** There is no Outlook add-in, Teams app or Slack app surface. See `ECOSYSTEM-PLAN.md` and
  [UNIFIED_INTEGRATION_PLAN.md](UNIFIED_INTEGRATION_PLAN.md) (Proof A: Outlook; Proof B: Microsoft Teams with direct messages).
- **GitHub.** There is no GitHub provider in this repository. `@appport/github` lives in a separate repository and does
  not follow `appport.provider/2`.
