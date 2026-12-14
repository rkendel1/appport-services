# Workstream B: Unified integration foundation (final report)

Claim classes:
* **Impl**: Implemented.
* **Local**: Tested locally.
* **Real**: Tested against a real provider or managed environment.
* **Stand-in**: Demonstrated only with a stand-in.
* **Design**: Designed.
* **Blocked**: Blocked.

## Branches, commits, PRs

The appport-services CI on PR 65 is green: test, plus each provider package.


| Repo | Branch | Commits (base) | PR |
|---|---|---|---|
| appport-services | `claude/unified-integration-foundation` | `6553a39`, `b61af2e` (base `919d28a`) | https://github.com/rkendel1/appport-services/pull/65 |
| org-agent | `claude/unified-integration-foundation` | `76d6fa9` (base `edd5924`) | https://github.com/rkendel1/org-agent/pull/84 |
| appport | none | no change (`035de65`) | none |

Nothing is merged or deployed.

## Claims

| # | Claim | Class | Evidence |
|---|---|---|---|
| B0 | Read-only audit of AppPort, appport-services, FeltKit, AuthBoundry, org-agent and the app repos | Done | Audit notes kept out of this public repository (they cover private repositories); the conclusions are in INTEGRATION_CONTRACT.md |
| B1 | The canonical contract is AppPort's existing one: `appport.provider/2`, manifest `appport/1`, authorization and delegation, evidence, `providerConformance`. Every element is mapped to its owning symbol with status and gaps. | Design + Impl (already in AppPort) | `appport-services/docs/integrations/INTEGRATION_CONTRACT.md` |
| B2a | **No AppPort core change was needed or made.** The types, schemas, validators and conformance the order asked for already exist in `@appport/protocol`, `@appport/core` and `@appport/testing`. Adding a parallel set would duplicate them. | Finding | B0 audit §1, §14 |
| B2b | Host-level conformance harness `integrationContract(fixture)`, invariants I1–I10 | Impl, Local | `tests/support/integration-contract.ts` |
| B2c | Existing provider adapted: Google Calendar (11/11). Microsoft Calendar also adapted (10/10; it has no inbound events). There is no GitHub provider in appport-services, so none was adapted. | Local, against simulators (Stand-in: `GoogleSimulator`, `GraphSimulator`, `TestAuthority`, `MemoryCustody`) | `tests/integration-contract*.test.ts` |
| B2d | Backward compatible: no provider or host code changed. Full suite 563 pass, 0 fail. | Local | `npm test` in appport-services |
| B3 | The tests cover register and discover (I1), discovery not being authority (I2), the authorized call with one decision (I3), stale discovery (I4), disabled and revoked connections (I5), agent vs person connection (I6), revoked delegation (I6b), correlation, provenance and no credentials (I7), idempotency (I8), failed and unknown outcomes (I9), and inbound replay and forgery (I10) | Local, simulators | as above |
| B3' | Missing or expired authority: covered by I2 (no grant) and I6b (revoked). **Expiry by time is not separately tested.** | Partial | |
| B4a | EVE adapter: `fromAppPortManifest`, `appportRequest`, `appportOutcome` | Impl, Local (5/5) | org-agent `feltkit/_appport.ts`, `tests/appport-adapter.test.ts` |
| B4b | EVE and a deterministic app on the same capability against a real `@appport/server` 1.5.3: idempotency, attribution, FORBIDDEN, UNAUTHORIZED after revocation, unknown on a timeout or a lost answer (9/9) | Real AppPort server, Local. The sessions are a Stand-in issued by the script. | `docs/appport-adapter/live-check.mjs`, `live-check.result.json` |
| B4c | EVE discovery and invocation wired to AppPort (`feltkit/apps.ts`) | **Not done.** Next step, documented. | `docs/appport-adapter/README.md` |
| B4d | org-agent's own suite (`feltkit test`) and `tsc` on the new files | Not run locally (disk). Tested in CI on PR 84: `npx tsc --noEmit -p .` passed and the unit suite (`npm test`) passed. The browser step failed in 2 tests (`approval-lifecycle`, `onboarding`): `scenarios/harness.ts` asks FeltKit 0.6.6 for a `"scenario"` session kind it does not have. Those tests and that harness are not touched here. main has had no full CI run since 0.6.6 was published (its last run stopped at `npm ci`), so this is a main/FeltKit mismatch, not a regression from this change. | |
| B4e | EVE is not required for registration, discovery or invocation | Local (the deterministic client in the live check; I1–I10 use no EVE) | |
| B5 | Plan for Outlook/M365, Teams including DMs, Google Workspace, Slack, the browser extension, the Outlook add-in, desktop, public APIs, webhooks and SDKs, and FeltKit-native. Proof A (Outlook) and Proof B (Teams DMs) with prerequisites, owners, order, acceptance tests and limits | Design | `docs/integrations/UNIFIED_INTEGRATION_PLAN.md` |
| — | Any real provider (Google, Microsoft, Slack, Stripe) | **Blocked**: D-2, D-4 and D-5 tenants, and the Stripe test key | |
| — | Real AuthBoundry as the decider in the harness | **Blocked**: D-3. The harness uses `TestAuthority`. | |

## Commands

* appport-services: `npm ci && npm test`, or `npm run build && node --test dist/tests/integration-contract*.test.js`.
* org-agent: `npm test` (CI), and `node docs/appport-adapter/live-check.mjs <node_modules with @appport/{core,server,authorization,schema,protocol}> [out.json]`.

## Remaining work, in order

1. Wire `_appport.ts` into `feltkit/apps.ts` (discovery and invocation), keeping `eve-capabilities/1` for apps that have not moved.
2. Shared person identity and agent credentials in AuthBoundry and FeltKit.
3. D-1: one connection host (move FeltKit's host to Services).
4. The Teams provider on simulators plus I1–I10 (Proof B step 1). It can start now.
5. Live tenants (D-2, D-4, D-5) for any Real evidence.
6. The Outlook add-in pane and the token exchange (Proof A), after shared person identity.
