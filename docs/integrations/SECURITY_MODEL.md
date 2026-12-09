# Integration security model

Each property names the code that enforces it and the test that shows it. Tests run against local stand-ins.

| Property | Enforcement | Evidence |
|---|---|---|
| Default deny: a connection grants nothing | every provider capability passes `ServiceGateway` → AuthBoundry | `integration-host` "default deny"; `google-calendar-host` "default deny and ownership" |
| Ownership: person connections used only by that person or a job they enqueued | `assertOwnerUse` in `service.ts` | `integration-host` "ownership" |
| Tenant isolation | all stores keyed by tenant + application; reads scoped | `integration-host` "tenant isolation" |
| No silent scope expansion | callback refuses a grant beyond the request, revokes it at the provider, connection `failed` | `integration-host` "scopes" |
| Least privilege per call | `attributes.oauthScopes` checked before any request | both host suites |
| Authorization request integrity | PKCE S256, state stored as sha256 only, single use (CAS), 10 min TTL, same principal, same tenant/app | `integration-host` "callback failures" |
| No credential leakage | material only in custody; FeltDB scanned for tokens in tests; token errors never echo bodies; provider cannot set credential headers | "no-leak scan", "egress" tests |
| Egress | HTTPS + exact allow-listed hosts per provider (private networks only when the host opts in) | "egress" test |
| Renewal safety | single flight in process + durable lease across processes; rotated refresh tokens stored; a missing refresh token in the response keeps the old one | "renewal" tests (incl. Google no-rotation) |
| Revocation | state `revoked` first (use ends immediately), RFC 7009 at the provider, then custody removal; provider failure recorded, not hidden | "revocation" tests |
| Inbound events | provider verifier with rotation, durable dedupe on `<provider>:<id>`, replay refused | `google-calendar-host` "push" |
| Unknown outcomes | never retried automatically; verification probe declared | package + host tests |

## Authentication vs delegated authorization

Connecting a Google account to read a calendar is **delegated authorization** (OAuth 2.0): Services holds a grant to
act at Google on the person's behalf. Signing a person in with Google is **authentication** (OIDC): it establishes who
the principal is. The integration host deliberately does not produce principals: an `id_token` from a connection is
never used as identity. Sign-in with Google/Apple/Entra/GitHub/OIDC/SAML belongs to AuthBoundry, which mints the
principals Services verifies. Slice 5 (Google and Apple identity "via AuthBoundry") could not be done here because
AuthBoundry's code is outside this session's access.

## Cryptography

No custom primitives: Node `crypto` (SHA-256, HMAC-SHA256, `randomBytes`, `timingSafeEqual`). Google push tokens are
HMAC-SHA256(signing secret, channel id), compared in constant time across all current secrets.

## Known risks

- Two OAuth connection hosts may exist (FeltKit per RFC 0001, Services here). Divergent security behavior is possible
  until one is chosen (IMPLEMENTATION_PLAN D-1).
- Behavior is proven against simulators. Real providers can differ (e.g. Google's handling of partial scopes, refresh
  token reissue). First live runs must be in a sandbox account (DEC-5).
- Push channel tokens are only as secret as the inbound integration's signing secret; rotating it invalidates open
  channels' tokens unless the previous secret is kept until they expire.
