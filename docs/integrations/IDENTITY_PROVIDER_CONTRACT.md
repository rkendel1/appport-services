# Identity-provider contract (`boundry.identity.assertion/1`)

Defined in `packages/identity-providers/src/contract.ts`. Provider-independent; provider specifics stay in adapters.

## Provider adapter (`IdentityProviderAdapter`)

| Member | Contract |
|---|---|
| `id`, `issuer` | adapter id (`google`, `apple`) and the issuer it verifies |
| `policy` | a versioned `VerificationPolicy` (`id`, accepted `issuers`, `algorithms`, clock tolerance, max token age, reauthentication max age). Replaceable without code changes; its id is recorded in every assertion |
| `hosts` | the exact egress allow-list |
| `pkce` | whether the request carries PKCE (Google yes; Apple's documented web flow has no PKCE) |
| `redirectUris` | registered redirect URIs; any other is refused before a request is built |
| `authorizationUrl(input)` | builds the provider request from state, nonce, PKCE challenge, redirect URI, purpose |
| `parseCallback(params)` | reads state, code, provider error, and unsigned first-authorization profile (Apple) |
| `exchangeCode(input)` | client authentication is the adapter's; returns `{ idToken, grant }` (grant: Apple refresh token, else null) |
| `verifyIdToken(token, {nonce, now})` | full verification; throws a typed `IdentityError` |
| `assertionFields(verified, callback)` | e-mail, profile, namespaced attributes |
| `disconnect(grant)` | ends the app's authorization at the provider (`revoked` / `not_supported` / `failed`) |
| `keyHealth()` | JWKS state for operations: key ids, fetched / fresh-until, refresh count, last error |

## Assertion (`IdentityAssertion`)

`contract`, `provider`, `issuer`, `subject`, `audience`, `tenantId` (from the transaction), `purpose`,
`authenticatedAt` (`auth_time`, else `iat`), `issuedAt`, `expiresAt`, `verifiedAt`, `email` (`address`, `verified`,
`privateRelay`) or null, `profile` (with `source`: `id_token` or `first_authorization`) or null, `attributes`
(namespaced: `google.hd`, `apple.real_user_status`), and `evidence` (`policy`, `algorithm`, `keyId`, `tokenDigest`,
`nonceVerified: true`, `pkce`, `transactionId`). Frozen. It carries no token, code, nonce, state or secret.

**Identity is (issuer, subject)**, scoped by tenant at the authority. E-mail and profile are attributes.

## Authority (`IdentityAuthority`)

The calls the authority (AuthBoundry) must offer. They are a contract, not an AuthBoundry API:

| Call | Required behavior |
|---|---|
| `signIn({assertion, grant})` | resolve by (tenant, issuer, subject); a new identity creates a person only if the tenant admits registration; never resolve by e-mail; open a **new** session (new random id) |
| `link({sessionId, assertion, grant})` | session live, same tenant, recently authenticated; refuse an identity linked to another person (`identity_linked_elsewhere`) or already linked (`identity_already_linked`) |
| `reauthenticate({sessionId, assertion})` | the identity must belong to the session's person (`different_person`); issue a new session id |

Grants go into the authority's custody and are never returned to applications. Unlinking (an authority operation,
not a flow call) needs a recent authentication and refuses the last identity; the authority calls
`adapter.disconnect(grant)`.

`ReferenceIdentityAuthority` (`/testing`) implements these rules so they can be tested. It is in memory and is not an
authority.

## Mapping to AuthBoundry

`toAuthBoundryExternalIdentity(assertion)` returns `{ connector, subject, attributes }`, the JSON shape of
AuthBoundry's documented `ExternalIdentity` (PR 6D specification in `@authboundry/core` 1.20.0). The attributes are
namespaced strings (`<provider>.issuer`, `.authenticated_at`, `.verification_policy`, `.email`, `.email_verified`,
`.email_private_relay`, `.name`, `.profile_source`, plus the provider attributes). AuthBoundry's documented
operations `provider_response` ("verify an identity through an external provider") and `identity_link` ("link another
verified external identity to the same principal") correspond to `signIn` and `link`. How AuthBoundry would accept
this from outside its runtime is unresolved: see the blocker in IDENTITY_ARCHITECTURE.md.

## Transactions

`TransactionStore.put` / `consume(id)` → transaction, `"used"`, or `null`. `consume` must be atomic. The id is
sha256(state); state itself is not stored. A transaction holds provider, tenant, purpose, redirect URI, nonce, PKCE
verifier, sha256(browser binding), sha256(session) for link and reauthentication, and creation and expiry (default
10 minutes). `MemoryTransactionStore` is for tests and single processes; production needs the authority's durable
store.

## Error codes

Flow: `invalid_request`, `provider_not_enabled`, `redirect_uri_not_allowed`, `state_unknown`, `state_replayed`,
`state_expired`, `binding_mismatch`, `session_binding_mismatch`, `session_required`, `provider_denied`.
Provider and token: `token_exchange_failed`, `provider_unavailable`, `egress_denied`, `discovery_mismatch`,
`id_token_missing`, `id_token_malformed`, `algorithm_not_allowed`, `unknown_key`, `signature_invalid`,
`issuer_mismatch`, `audience_mismatch`, `authorized_party_mismatch`, `hosted_domain_mismatch`, `token_expired`,
`token_not_yet_valid`, `token_too_old`, `nonce_mismatch`, `subject_missing`, `reauthentication_required`.
Authority: `registration_closed`, `session_invalid`, `tenant_mismatch`, `identity_linked_elsewhere`,
`identity_already_linked`, `last_identity`, `identity_unknown`, `different_person`.
