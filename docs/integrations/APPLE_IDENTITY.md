# Sign in with Apple (`appleIdentityProvider`)

Sign in with Apple for the web, following Apple's REST API documentation. **Simulator-verified only.**

| Item | Value |
|---|---|
| Authorization | `https://appleid.apple.com/auth/authorize`, `response_type=code`, `state`, `nonce`; with scopes (`name email`) `response_mode=form_post` (Apple requires it), otherwise `query` |
| Token | `https://appleid.apple.com/auth/token`; client authentication with a **client secret JWT** (below) |
| Keys | `https://appleid.apple.com/auth/keys`, with the same cache and rotation rules as Google |
| Revoke | `https://appleid.apple.com/auth/revoke`, `token_type_hint=refresh_token` |
| Policy `apple-siwa/1` | issuer `https://appleid.apple.com`, RS256, ±60 s, `iat` within 600 s, reauthentication within 300 s |
| Redirect URIs | https only (Apple does not accept loopback http) |

**Client secret.** `appleClientSecret` builds it with `jose` (`importPKCS8`, `SignJWT`) as Apple specifies:
- header `{alg: ES256, kid: <key id>}`;
- claims `iss` = team id, `iat`, `exp` (default 1 h; more than 15 777 000 s / 6 months is refused), `aud` = `https://appleid.apple.com`, `sub` = client id.

The secret is cached until one minute before expiry. The `.p8` private key is resolved through `privateKey: () => Promise<string>` from the authority's custody. No custom signing.

**Identity** is (`https://appleid.apple.com`, `sub`). This is stable per team.

**E-mail.** Apple sends `email_verified` and `is_private_email` as the strings `"true"` / `"false"` (or as booleans), and both forms are read. A private relay address (`@privaterelay.appleid.com`, or `is_private_email`) is marked `privateRelay: true`: it is a per-app forwarding address, not the person's own address. Two identities with different relay addresses can belong to one person, and the same e-mail across providers does not prove one person. The e-mail is never a key.

**Name.** Apple sends the name only on the **first** authorization, as unsigned JSON in the form field `user`.
- It becomes `profile` with `source: "first_authorization"`: display information only.
- The authority keeps it when later sign-ins carry none (tested).
- The unsigned `user` field never affects identity or e-mail; both come only from the signed token (tested with a forged `user`).
- A malformed `user` is ignored.

**Grant.** The refresh token Apple returns is handed to the authority as a `ProviderGrant`. It is the handle needed to revoke the app's authorization (Apple requires revocation on account deletion). Applications never see it. `disconnect(grant)` revokes it.

**Not over-generalized.** Client-secret JWT, form_post, the `user` field, string booleans and private relay are all in `apple.ts`, not in the shared contract.

**Not done:** a live run (needs an Apple Developer team, Services ID, key and verified domain).
