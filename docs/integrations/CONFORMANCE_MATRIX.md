# Conformance matrix (2026-12-09)

Legend: **T** tested here against a stand-in · **L** verified against the live provider · **—** not implemented ·
**n/a** does not apply. No cell is **L**: no live provider credentials were available.

## Providers × behaviors

| Behavior | testcal (test fixture) | Google Calendar | Microsoft Calendar | Stripe | Slack |
|---|---|---|---|---|---|
| providerConformance checks 1–4 | n/a (fixture) | T | T | T (pre-existing) | T except search on a bot connection (person-only by design; asserted) |
| providerConformance check 5 (webhooks) | n/a | T except tampered body (no body exists; asserted) | T except 4 sub-checks that assume a signature header + timestamp (clientState is in the body; asserted exactly) | T | T (all sub-checks) |
| OAuth connect / callback / PKCE | T | T (simulator) | T (tenant-specific authority) | n/a (API key) | T (profile: `scope`/`user_scope`, token_type bot/user; PKCE sent, Slack's use unverified) |
| Partial grant → per-capability refusal | T | T | T (ReadBasic only) | n/a | T |
| Scope expansion refused | T | — (not separately tested for Google) | `record` policy: extra consented permission recorded, not granted (T) | n/a | `record` policy (Slack reports cumulative grants); refusal never revokes (`sharedGrants`) |
| Renewal, single flight | T | T (single call) | T | n/a | T (token rotation) |
| Refresh-token rotation | T | n/a (Google does not rotate; keep-old path T) | T (spent token refused by simulator) | n/a | T (both tokens rotate) |
| invalid_grant → reauthorization_required → restore | T | T | T (consent removed) | n/a | T (`credential_rejected`, uninstall; reauthorize same workspace) |
| Central revocation at provider (RFC 7009) | T | T | n/a: no endpoint; `not_supported` recorded, subscriptions deleted (T) | — | T via profile (`auth.revoke`) |
| Default deny | T | T | T | (FeltKit-hosted) | T |
| Ownership (person) | T | T | T | n/a | T |
| Tenant isolation | T | — (covered by host) | T (subscriptions and events) | — | T (connections and inbound events) |
| Durable idempotency across instances | T | provider-native (event id) T | provider-native (transactionId, simulator assumption) T | T (package) | host keys T; Slack has none for posts (metadata reference, T) |
| Unknown outcome → no retry + resolution path | T | T | T | T | T |
| Error normalization (rate limit, 5xx, auth) | partial T | T | T (429, 503 + Retry-After, 401) | T | T (429, ok:false codes, 5xx) |
| Inbound events: verify, rotation, dedupe | n/a | T | T | T (fixture verifier) | T (v0 HMAC, ±5 min, event_id dedupe, Slack retries) |
| Endpoint validation handshake | n/a | n/a | T (window-limited) | n/a | T (`url_verification` via webhook result) |
| Incremental sync + cursor expiry → full round | n/a | T | T | n/a | n/a |
| Normalized events delivered to app (sync) | — | T | T | — (generic normalize not applied) | T (inbound events, not sync) |
| Subscription renewal | n/a | T (re-watch + stop old) | T (PATCH; lifecycle-driven renew; resubscribe on removal) | n/a | n/a (app-level event subscriptions) |
| Missed-notification reconciliation | n/a | T (timer) | T (lifecycle `missed` + timer) | n/a | — (Slack has no replay API; Slack retries only) |
| Duplicate states suppressed | n/a | T | T | n/a | T (per event and connection) |
| Live provider run | n/a | **not done** | **not done** | opt-in suite exists; not run (no keys) | **not done** |

## Slices × directive

| Slice | Status |
|---|---|
| 0 Audit | done, with blockers (other repos not accessible): INTEGRATION_INVENTORY.md |
| 1 Foundation | done: `src/integrations`, 20 tests |
| 2 Google Calendar | done against simulator: 14 package tests, 7 host tests, 2 sync host tests; not live-verified |
| 3 Outlook / Microsoft Graph | done against simulator: 15 package tests, 10 host tests; not live-verified. D-1 resolved (FeltKit migration pending) |
| 4 Slack | done against simulator: 17 package tests, 17 host tests; not live-verified (D-5) |
| 5 Google + Apple identity via AuthBoundry | provider layer done against simulators (55 package tests); **not integrated into AuthBoundry** (no connector extension point in 1.20.0); not live-verified |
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
| Root suite | 541 / 541 pass (was 524 after Slice 3) |
| Google Calendar package suite | 14 / 14 pass |
| Microsoft Calendar package suite | 15 / 15 pass |
| Stripe package suite | 59 / 59 pass (unchanged) |
| Slack package suite | 17 / 17 pass |
| Slice 4 host changes (pre-existing files) | 7 files, +207 / −19 lines (OAuth profile, account identity, `credential_rejected`, health timestamps, inbound-events wiring, reserved collection) |
| Slice 4 new host module | `inbound-events.ts`, 325 lines (shared host now 3,580 lines) |
| Slack provider production code (`src/*.ts`, excl. testing) | 1,304 lines |
| Slack simulator + harness | 746 lines |
| Bugs/gaps found while adding Slack | host: default scope request and strategy scope declaration (Slack's scopes differ per token kind: filtered by owner kind); a refused grant would have been revoked though Slack shares bot tokens (`sharedGrants`); custody holds strings, so signing-secret overlap is not possible for Slack (documented cut-over) |
