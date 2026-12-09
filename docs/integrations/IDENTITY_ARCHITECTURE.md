# Identity architecture: Google and Apple sign-in for Boundry (Slice 5, 2026-12-09)

Status: **provider layer built and simulator-verified; not integrated into AuthBoundry** (blocker below). Nothing
here is live-verified against Google or Apple.

## Who owns what

| Concern | Owner | Where |
|---|---|---|
| Proving who signed in at Google / Apple (authorization request, code exchange, ID-token verification, JWKS) | provider adapters | `packages/identity-providers` (`@appport/identity-providers`, private) |
| Accepting an assertion, resolving the person, sessions and their lifecycle, linking policy, reauthentication, registration policy, custody of provider grants and client secrets, identity audit | **AuthBoundry** (the identity authority) | AuthBoundry runtime; stated as the `IdentityAuthority` contract |
| Delegated access to provider APIs (Google Calendar, Graph, Slack) | AppPort Services | `src/integrations` (unchanged) |
| Using the signed-in person | applications | receive an AuthBoundry session; never provider tokens |

AppPort Services does **not** import the identity package and does not become an identity authority. The package
is separate so that identity and delegated integration infrastructure are not merged: a Google sign-in requests only
`openid email profile` (API scopes are refused at construction), keeps no Google token, and grants nothing in
Services. Calendar access is a separate Services connection with its own consent.

## What was discovered (the basis for this design)

Sources: `@authboundry/core` 1.20.0 as published on npm (README, docs, `.d.ts`, strings of the native binary),
`@feltdb/feltkit` 0.6.1, `@feltdb/core` 0.26, this repository. AuthBoundry's source repository is outside this
session's access.

- AuthBoundry exposes a browser relying-application adapter (`server.d.ts`: `beginLogin({application, provider,
  tenant, returnTo})`, `completeLogin`, `session`, `logout`) and an authorization protocol (`appport.d.ts`).
- Its documented external-identity architecture (`docs/PR_6D_EXTERNAL_IDENTITY_ARCHITECTURE_SPECIFICATION.md`): a
  Rust `AuthConnector` trait in its runtime returning `ExternalIdentity { connector, subject, attributes }`; identity
  resolved by (connector, subject), never e-mail; linking single-identity and never automatic by e-mail; sessions
  are AuthBoundry objects.
- Its Google connector reads identity from Google's userinfo endpoint; no ID-token or JWKS verification and no Apple
  connector were found in the binary. Its README: "This release does not provide production implementations for
  Google OAuth, GitHub OAuth, Microsoft, Apple, SAML…".
- Connectors are compiled into the native runtime. **There is no published extension point** for registering an
  external connector.
- FeltKit 0.6.1 has its own Google/GitHub/OIDC sign-in that reads userinfo and selects the account by verified
  e-mail (`AccountStore.signInWithProvider`). That contradicts this slice's rule that e-mail never merges identities.
  It was not changed here (not in scope, not this repository); it is recorded as a finding.

So: AuthBoundry is the right authority and its documented model matches this slice's rules, but it has no
production Google/Apple verification to reuse and no way to plug one in from outside. This slice therefore builds the
verified provider layer as an independent package, states the authority contract it needs, and maps its output to
AuthBoundry's documented `ExternalIdentity` shape. It does not invent an AuthBoundry API.

## Flow

```
application ──begin(provider, tenant, purpose, redirectUri[, sessionId])──▶ IdentityFlow
     ◀── authorizationUrl + binding (HttpOnly cookie) ──
browser ──▶ Google / Apple ──▶ redirect URI (query, or Apple form_post)
application ──complete(provider, parameters, binding[, sessionId])──▶ IdentityFlow
   IdentityFlow: consume transaction (single use) → check expiry, browser binding, session binding, tenant's
   enabled providers → exchange code (PKCE for Google; ES256 client secret for Apple) → verify ID token (alg,
   key, signature, iss, aud, azp, exp, iat age, nbf, nonce) → freshness for link/reauth → frozen IdentityAssertion
   → exactly one IdentityAuthority call (signIn | link | reauthenticate)
     ◀── authority's session reference and person id (never provider credentials)
```

The transaction is the only source of tenant, purpose, redirect URI and session; callback parameters cannot choose
them. Verification and session creation are separate steps: the adapter and flow never create a session.

## Components

| Module | Role |
|---|---|
| `contract.ts` | `IdentityAssertion` (`boundry.identity.assertion/1`), `IdentityProviderAdapter`, `IdentityAuthority`, `VerificationPolicy`, typed `IdentityError` codes |
| `oidc.ts` | shared OIDC pieces: egress-guarded fetch, discovery (issuer must match), `JwksCache` (max-age, rotation refresh, rate limit, bounded stale-if-error), `verifyIdToken` on `jose` |
| `flow.ts` | `IdentityFlow` (begin / complete), `TransactionStore` (atomic single-use consume), evidence events |
| `google.ts` | Google adapter (`google-oidc/1` policy) |
| `apple.ts` | Apple adapter (`apple-siwa/1`), `appleClientSecret` |
| `authboundry.ts` | `toAuthBoundryExternalIdentity`: assertion → documented `ExternalIdentity` JSON shape |
| `testing/` | `ProviderSimulator` (Google, Apple), `ReferenceIdentityAuthority` (contract test double, **not** an authority) |

Shared code is limited to what both providers do identically under OIDC. Apple specifics (client-secret JWT,
form_post, unsigned first-authorization `user`, string booleans, private relay, refresh-token revocation) stay in
`apple.ts`. Google specifics (`hd`, `prompt=login`/`max_age`, two issuer spellings) stay in `google.ts`.

## Blocker (exact)

Integration into AuthBoundry needs one of:

1. a connector in AuthBoundry's runtime (`crates/providers`, `rkendel1/authboundry`) that performs this verification
   (a port of `oidc.ts` / `apple.ts` rules to Rust, or a call-out to this package). This needs AuthBoundry source access
   and an AuthBoundry release; or
2. a published AuthBoundry extension point that accepts an externally verified `ExternalIdentity` (the mapping is
   ready in `authboundry.ts`). No such API exists in 1.20.0.

Until one exists, applications cannot sign in with these adapters through AuthBoundry, and **the identity feature is
not complete**. The `ReferenceIdentityAuthority` is a test double for the contract, not a substitute.

See IDENTITY_PROVIDER_CONTRACT.md, GOOGLE_IDENTITY.md, APPLE_IDENTITY.md, IDENTITY_SECURITY_MODEL.md.
