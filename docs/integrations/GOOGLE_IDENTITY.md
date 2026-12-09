# Sign in with Google (`googleIdentityProvider`)

OpenID Connect authorization code flow, following Google's OpenID Connect documentation. **Simulator-verified only.**

| Item | Value |
|---|---|
| Authorization | `https://accounts.google.com/o/oauth2/v2/auth`, `response_type=code`, `scope=openid email profile`, `state`, `nonce`, PKCE `S256` |
| Token | `https://oauth2.googleapis.com/token`, `client_secret_post`; only `id_token` is used. The access token is discarded; no offline access |
| Keys | `https://www.googleapis.com/oauth2/v3/certs`, cached for the response's `Cache-Control` max-age (capped at 24 h), refreshed early when a token names an unknown `kid` (at most once a minute) |
| Issuers accepted | `https://accounts.google.com`, `accounts.google.com` (both are documented by Google) |
| Policy `google-oidc/1` | RS256 only; ±60 s clock tolerance; `iat` within 600 s; link and reauthentication need `auth_time` within 300 s |
| Egress | `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`, https only, redirects not followed |

**Identity** is (`https://accounts.google.com`, `sub`). `email` is lowercased and carried with Google's
`email_verified` (true only for the boolean `true`). It is never a key. `hd` (Workspace domain) becomes the attribute
`google.hd`; with `hostedDomain` configured, the request carries `hd` and the signed claim must match
(`hosted_domain_mismatch`).

**Link and reauthentication** send `prompt=login` and `max_age=0`. The flow then requires `auth_time` (else `iat`)
within the policy's reauthentication window.

**No API access.** Only `openid`, `email` and `profile` are accepted; any other scope throws at construction. A
Google sign-in therefore cannot grant Calendar (or any API) access. That is a Services connection with separate
consent. `disconnect` returns `not_supported`: there is no grant to revoke.

**Configuration:**
- `clientId`;
- `clientSecret: () => Promise<string>`, resolved from the authority's custody at use and never stored in configuration;
- `redirectUris`: https, or http on loopback only, no fragment;
- optional `hostedDomain`, `policy`, `transport`, `now`.

**Not done:** a live run against Google (needs an OAuth client and test account, D-2).
