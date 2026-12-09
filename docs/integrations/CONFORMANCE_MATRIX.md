# Conformance matrix (2026-12-09)

Legend: **T** tested here against a stand-in · **L** verified against the live provider · **—** not implemented ·
**n/a** does not apply. No cell is **L**: no live provider credentials were available.

## Providers × behaviors

| Behavior | testcal (test fixture) | Google Calendar | Stripe |
|---|---|---|---|
| providerConformance checks 1–4 | n/a (fixture) | T | T (pre-existing) |
| providerConformance check 5 (webhooks) | n/a | T except tampered body (no body exists; asserted) | T |
| OAuth connect / callback / PKCE | T | T (simulator) | n/a (API key) |
| Partial grant → per-capability refusal | T | T | n/a |
| Scope expansion refused | T | — (not separately tested for Google) | n/a |
| Renewal, single flight | T | T (single call) | n/a |
| Refresh-token rotation | T | n/a (Google does not rotate; keep-old path T) | n/a |
| invalid_grant → reauthorization_required → restore | T | T | n/a |
| Central revocation at provider (RFC 7009) | T | T | — |
| Default deny | T | T | (FeltKit-hosted) |
| Ownership (person) | T | T | n/a |
| Tenant isolation | T | — (covered by host, not repeated) | — |
| Durable idempotency across instances | T | provider-native (event id) T | T (package) |
| Unknown outcome → no retry + verification probe | T | T | T |
| Error normalization (rate limit, 5xx, auth) | partial T | T | T |
| Inbound events: verify, rotation, dedupe | n/a | T | T (fixture verifier) |
| Normalized events delivered to app | — | — | — |
| Push channel renewal | n/a | — | n/a |
| Live provider run | n/a | **not done** | opt-in suite exists; not run (no keys) |

## Slices × directive

| Slice | Status |
|---|---|
| 0 Audit | done, with blockers (other repos not accessible): INTEGRATION_INVENTORY.md |
| 1 Foundation | done: `src/integrations`, 20 tests |
| 2 Google Calendar | done against simulator: 13 package + 7 host tests; not live-verified |
| 3 Outlook / Microsoft Graph | not started |
| 4 Slack | not started |
| 5 Google + Apple identity via AuthBoundry | blocked: AuthBoundry not accessible |
| 6 DX + control plane | partial: management capabilities exist; no UI page, no examples beyond tests/READMEs |
| 7 Expansion | not started |

## Measured (this branch)

| Measure | Value |
|---|---|
| Shared integration host (`src/integrations/*.ts`) | 1,962 lines |
| Google Calendar provider-specific production code (`src/*.ts`, excl. testing) | 903 lines |
| Google simulator + harness | 492 lines |
| Changes to shared host needed to add Google Calendar | 1 (provider id regex: no hyphens) |
| Bugs found by tests while adding Google | 1 in provider (`UNAVAILABLE` not an error code), 0 in host |
| Root suite | 512 / 512 pass (baseline 485) |
| Google Calendar package suite | 13 / 13 pass |
| Stripe package suite | 59 / 59 pass (unchanged) |
