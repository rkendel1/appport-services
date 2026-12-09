# Conformance matrix (2026-12-09)

Legend: **T** tested here against a stand-in · **L** verified against the live provider · **—** not implemented ·
**n/a** does not apply. No cell is **L**: no live provider credentials were available.

## Providers × behaviors

| Behavior | testcal (test fixture) | Google Calendar | Microsoft Calendar | Stripe |
|---|---|---|---|---|
| providerConformance checks 1–4 | n/a (fixture) | T | T | T (pre-existing) |
| providerConformance check 5 (webhooks) | n/a | T except tampered body (no body exists; asserted) | T except 4 sub-checks that assume a signature header + timestamp (clientState is in the body; asserted exactly) | T |
| OAuth connect / callback / PKCE | T | T (simulator) | T (tenant-specific authority) | n/a (API key) |
| Partial grant → per-capability refusal | T | T | T (ReadBasic only) | n/a |
| Scope expansion refused | T | — (not separately tested for Google) | `record` policy: extra consented permission recorded, not granted (T) | n/a |
| Renewal, single flight | T | T (single call) | T | n/a |
| Refresh-token rotation | T | n/a (Google does not rotate; keep-old path T) | T (spent token refused by simulator) | n/a |
| invalid_grant → reauthorization_required → restore | T | T | T (consent removed) | n/a |
| Central revocation at provider (RFC 7009) | T | T | n/a: no endpoint; `not_supported` recorded, subscriptions deleted (T) | — |
| Default deny | T | T | T | (FeltKit-hosted) |
| Ownership (person) | T | T | T | n/a |
| Tenant isolation | T | — (covered by host) | T (subscriptions and events) | — |
| Durable idempotency across instances | T | provider-native (event id) T | provider-native (transactionId, simulator assumption) T | T (package) |
| Unknown outcome → no retry + resolution path | T | T | T | T |
| Error normalization (rate limit, 5xx, auth) | partial T | T | T (429, 503 + Retry-After, 401) | T |
| Inbound events: verify, rotation, dedupe | n/a | T | T | T (fixture verifier) |
| Endpoint validation handshake | n/a | n/a | T (window-limited) | n/a |
| Incremental sync + cursor expiry → full round | n/a | T | T | n/a |
| Normalized events delivered to app (sync) | — | T | T | — (generic normalize not applied) |
| Subscription renewal | n/a | T (re-watch + stop old) | T (PATCH; lifecycle-driven renew; resubscribe on removal) | n/a |
| Missed-notification reconciliation | n/a | T (timer) | T (lifecycle `missed` + timer) | n/a |
| Duplicate states suppressed | n/a | T | T | n/a |
| Live provider run | n/a | **not done** | **not done** | opt-in suite exists; not run (no keys) |

## Slices × directive

| Slice | Status |
|---|---|
| 0 Audit | done, with blockers (other repos not accessible): INTEGRATION_INVENTORY.md |
| 1 Foundation | done: `src/integrations`, 20 tests |
| 2 Google Calendar | done against simulator: 14 package tests, 7 host tests, 2 sync host tests; not live-verified |
| 3 Outlook / Microsoft Graph | done against simulator: 15 package tests, 10 host tests; not live-verified. D-1 resolved (FeltKit migration pending) |
| 4 Slack | not started |
| 5 Google + Apple identity via AuthBoundry | blocked: AuthBoundry not accessible |
| 6 DX + control plane | partial: management capabilities exist; no UI page, no examples beyond tests/READMEs |
| 7 Expansion | not started |

## Measured (this branch)

| Measure | Value |
|---|---|
| Shared integration host (`src/integrations/*.ts`) | 3,064 lines (of which sync engine, store and contract 953) |
| Changes to pre-existing Services code for Slice 3 | 9 files, +186 / −13 lines (sync wiring, `signingCredentialRef` in the gateway, reserved inbound handlers, scope policy, clock option) |
| Microsoft Calendar provider-specific production code (`src/*.ts`, excl. testing) | 1,210 lines |
| Graph simulator + harness | 636 lines |
| Google sync adapter | 141 lines (+ projection: recurrence, iCalUID, attendee name/resource) |
| Bugs found by tests while adding Microsoft | 2 in provider (input errors surfaced as INTERNAL_ERROR; draft field name mismatch caught by the structural type check), 0 in host |
| Root suite | 524 / 524 pass (was 512) |
| Google Calendar package suite | 14 / 14 pass |
| Microsoft Calendar package suite | 15 / 15 pass |
| Stripe package suite | 59 / 59 pass (unchanged) |
