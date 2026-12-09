# Identity security model

Each control, where it is enforced, and the test that shows it. Tests are in `packages/identity-providers/test/`
(`google`, `apple`, `shared`). All run against deterministic simulators that issue really signed tokens with real
keys. **No result here is a live verification.**

| Threat / rule | Control | Test |
|---|---|---|
| Unverified ID token | `verifyIdToken` on `jose`: signature against the issuer's JWKS, `iss`, `aud`, `exp`, `iat` age, `nbf`, required claims, then `sub`, `azp`, nonce. Decoded claims are never used before this | google/apple "refuses an ID token with …"; "forged signature" |
| Algorithm confusion (`none`, HS256 keyed with the public key, other algorithms) | the policy's algorithm list is checked against the header before any key is used, and jose's `algorithms` again | google "algorithm restrictions"; apple "HS256 header" |
| Issuer confusion | exact issuer list per policy; per-issuer key sets; a Google token is not an Apple token | apple "issuer confusion"; "wrong issuer" |
| Audience / authorized party | `aud` must be the client id; with several audiences, or any `azp`, `azp` must be the client id | "wrong audience"; "multiple audiences, foreign azp" |
| Expired / old / future tokens | `exp`, `maxTokenAge`, `nbf` with ±60 s tolerance | "expired token", "issued too long ago", "from the future" |
| Key rotation and removal | `JwksCache`: max-age, refresh on unknown `kid`, retired keys evicted at refresh, no private or symmetric keys accepted | "JWKS rotation", apple "key rotation" |
| JWKS hammering | unknown-`kid` refresh at most once per 60 s | "invented key ids" |
| State replay / CSRF / login CSRF | random 256-bit state; only sha256(state) stored; atomic single-use consume; a consumed state stays consumed after refusal; 10-minute expiry; browser binding cookie (digest compared) | "state replay, unknown state, expired state and a different browser" |
| Nonce replay | random nonce per transaction, compared in constant time; a missing nonce is refused | "wrong nonce", "missing nonce" |
| Code interception | PKCE S256 for Google; the code is redeemed only with the transaction's verifier and redirect URI | "PKCE"; "redirect URI the code was not issued for" |
| Redirect URI abuse | registered list, exact match; https (loopback http for Google only); no fragments | "redirect URIs" |
| E-mail-based takeover / silent merge | identity = (tenant, issuer, subject); e-mail never resolves; a verified-e-mail collision creates a separate person and a security event | shared "e-mail collision never merges" |
| Linking another person's identity | link needs a live, same-tenant, recently authenticated session bound to the transaction; an identity linked elsewhere is refused and logged | shared "takeover", "linking needs …" |
| Stale authentication for sensitive operations | link and reauthentication require provider `auth_time` within 300 s (`prompt=login`, `max_age=0`); authority link and unlink require a session authenticated within 5 minutes | shared "recent authentication", "unlinking" |
| Session fixation | every sign-in and reauthentication issues a new random session id; reauthentication retires the old one; sign-in refuses a caller-supplied session | shared "reauthentication rotates", "linking needs …" |
| Cross-tenant | the tenant comes from the transaction only; same subject in two tenants = two people; sessions are scoped by tenant | shared "cross-tenant isolation" |
| Default deny | providers off unless enabled per tenant; rechecked at completion; registration closed unless opened | shared "default deny", "registration closed" |
| Adapters do not create sessions | exactly one authority call, after full verification; none on refusal | shared "calls the authority exactly once" |
| Credential handling | client secret and Apple key resolved through functions at use (authority custody); Google access token discarded; Apple refresh token only in authority custody; nothing provider-secret in assertions, results or evidence | google "never carries API access"; apple "first sign-in"; shared "evidence" |
| Authentication evidence | `identity.flow.begun` / `verified` / `refused` with digests only (transaction id, subject digest, token digest, policy, key id, error code); authority keeps authentication history and security events | shared "evidence" |
| Egress | exact host allow-list, https, no URL credentials, redirects not followed, response size and time limits; discovery must name the configured issuer | shared "egress" |

## Mutation checks run (2026-12-09)

Removing each control and rerunning the suite:

| Control removed | Failing tests |
|---|---|
| nonce comparison | 4 |
| `azp` checks | 1 |
| browser binding | 1 |
| `maxTokenAge` | 1 |
| the policy's pre-check on `alg` | 0 |

The last result is expected: jose's own `algorithms` restriction still refuses the token, with the same error code. The pre-check is defence in depth.

## Known limits

- Simulators model the providers' documentation, not the providers themselves. A live run is needed before production.
- `MemoryTransactionStore` is not durable and not shared across processes. The authority must supply a durable, atomic
  store.
- The reference authority is a test double. Production policy (registration, session lifetime, linking rules,
  recovery) is AuthBoundry's to implement and was not verified here.
- Account recovery beyond "sign in with another linked identity" is not implemented. It is AuthBoundry policy.
- FeltKit 0.6.1 selects accounts by verified e-mail on sign-in, which this model forbids. It is recorded as a finding
  and was not changed.
