/**
 * `@appport/identity-providers`: identity-provider adapters for an identity authority (AuthBoundry).
 *
 *   Sign in with Google (OpenID Connect) and Sign in with Apple, on shared OIDC verification (jose): discovery, JWKS
 *   caching and rotation, ID token verification under versioned policies, single-use state, nonce and PKCE, browser
 *   binding. Adapters return verified identity assertions; the authority resolves people and owns sessions.
 *
 * Not part of AppPort Services: Services owns delegated connections, not identity. The simulators and the reference
 * authority (a contract test double) are in `@appport/identity-providers/testing`.
 */
export * from "./contract.js";
export { discoverOpenIdConfiguration, guardedFetch, JwksCache, safeEqual, tokenDigest, verifyIdToken, type Fetch, type JwksCacheOptions, type OpenIdConfiguration } from "./oidc.js";
export { digest, IdentityFlow, MemoryTransactionStore, pkceChallenge, type BeginInput, type BeginResult, type CompleteResult, type IdentityEvidence, type IdentityFlowOptions, type IdentityTransaction, type TransactionStore } from "./flow.js";
export { googleIdentityProvider, GOOGLE_ENDPOINTS, GOOGLE_HOSTS, GOOGLE_ISSUER, GOOGLE_POLICY_V1, type GoogleIdentityOptions } from "./google.js";
export { appleClientSecret, appleIdentityProvider, APPLE_ENDPOINTS, APPLE_HOSTS, APPLE_ISSUER, APPLE_MAX_CLIENT_SECRET_SECONDS, APPLE_POLICY_V1, APPLE_PRIVATE_RELAY_DOMAIN, type AppleClientSecretInput, type AppleIdentityOptions } from "./apple.js";
export { toAuthBoundryExternalIdentity, type AuthBoundryExternalIdentity } from "./authboundry.js";
