/**
 * The identity-provider contract: what a provider adapter (Google, Apple, any OpenID Connect issuer) gives an identity
 * authority, and what the authority must do with it.
 *
 * Division of responsibility (see IDENTITY_ARCHITECTURE.md):
 *
 *   provider adapter   proves who signed in at the provider: builds the authorization request, exchanges the code,
 *                      verifies the ID token (signature, issuer, audience, expiry, nonce) and returns a verified
 *                      IdentityAssertion. It never resolves accounts and never creates a session.
 *   identity authority (AuthBoundry) accepts or refuses the assertion, resolves the person by (issuer, subject),
 *                      links and unlinks identities, establishes and revokes sessions, enforces authentication
 *                      policy and reauthentication, holds provider grants in its custody, and records evidence.
 *   application        starts a flow and receives an authority session. It never sees provider tokens.
 *
 * Identity is (issuer, subject). An e-mail address is an attribute: it never selects or merges an account.
 * Signing in with Google grants no Google API access: delegated access is a separate AppPort Services connection.
 */

/** Why an authentication step was refused. Codes are stable; messages never contain tokens or secrets. */
export type IdentityErrorCode =
  | "invalid_request"
  | "provider_not_enabled"
  | "redirect_uri_not_allowed"
  | "state_unknown"
  | "state_replayed"
  | "state_expired"
  | "binding_mismatch"
  | "provider_denied"
  | "token_exchange_failed"
  | "provider_unavailable"
  | "id_token_missing"
  | "id_token_malformed"
  | "algorithm_not_allowed"
  | "unknown_key"
  | "signature_invalid"
  | "issuer_mismatch"
  | "audience_mismatch"
  | "authorized_party_mismatch"
  | "hosted_domain_mismatch"
  | "token_expired"
  | "token_not_yet_valid"
  | "token_too_old"
  | "nonce_mismatch"
  | "subject_missing"
  | "egress_denied"
  | "discovery_mismatch"
  // Authority decisions (the contract names them; the authority raises them).
  | "registration_closed"
  | "session_required"
  | "session_invalid"
  | "session_binding_mismatch"
  | "tenant_mismatch"
  | "reauthentication_required"
  | "identity_linked_elsewhere"
  | "identity_already_linked"
  | "last_identity"
  | "identity_unknown"
  | "different_person";

export class IdentityError extends Error {
  readonly code: IdentityErrorCode;
  readonly details: Readonly<Record<string, string | number | boolean>>;
  constructor(code: IdentityErrorCode, message: string, details: Record<string, string | number | boolean> = {}) {
    super(message);
    this.name = "IdentityError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export const isIdentityError = (value: unknown): value is IdentityError => value instanceof IdentityError;

/** Why a flow was started. The authority decides what each purpose may do. */
export type AuthenticationPurpose = "sign_in" | "link" | "reauthenticate";

/**
 * A versioned verification policy. Verification rules are data, replaceable without touching adapters or
 * applications; the policy id is recorded in every assertion's evidence.
 */
export interface VerificationPolicy {
  /** e.g. `google-oidc/1`. */
  readonly id: string;
  /** Accepted `iss` values, exactly. */
  readonly issuers: readonly string[];
  /** Accepted JWS algorithms. Never `none`, never HMAC for a public-key issuer. */
  readonly algorithms: readonly string[];
  /** Allowed clock skew, seconds. */
  readonly clockToleranceSeconds: number;
  /** An ID token older than this (by `iat`) is refused even if unexpired. */
  readonly maxTokenAgeSeconds: number;
  /** For `reauthenticate` and `link`: the authentication itself (`auth_time`, else `iat`) must be this recent. */
  readonly reauthenticationMaxAgeSeconds: number;
}

/** A verified e-mail claim. `verified` is the provider's statement; it proves control of the mailbox to the provider only. */
export interface AssertedEmail {
  readonly address: string;
  readonly verified: boolean;
  /** Apple private relay (`@privaterelay.appleid.com`): a per-app forwarding address, not the person's own. */
  readonly privateRelay: boolean;
}

export interface AssertedProfile {
  readonly name?: string;
  readonly givenName?: string;
  readonly familyName?: string;
  readonly picture?: string;
  readonly locale?: string;
  /**
   * `id_token`: signed by the provider. `first_authorization`: Apple's `user` form field, sent once, unsigned; the
   * authority may keep it as display information only, never as identity.
   */
  readonly source: "id_token" | "first_authorization";
}

/**
 * What a provider adapter returns after full verification. Every field was checked against the provider's signed ID
 * token except `profile` when `profile.source` is `first_authorization`.
 */
export interface IdentityAssertion {
  readonly contract: "boundry.identity.assertion/1";
  /** The adapter id (`google`, `apple`). */
  readonly provider: string;
  readonly issuer: string;
  /** The provider's stable subject (`sub`). With `issuer`, the identity. */
  readonly subject: string;
  readonly audience: string;
  /** The tenant the flow was started for (from the transaction, never from the callback). */
  readonly tenantId: string;
  readonly purpose: AuthenticationPurpose;
  /** When the person authenticated at the provider (`auth_time`, else `iat`), ISO 8601. */
  readonly authenticatedAt: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly verifiedAt: string;
  readonly email: AssertedEmail | null;
  readonly profile: AssertedProfile | null;
  /** Provider-specific attributes, namespaced (`google.hd`, `apple.real_user_status`). Policy inputs, never authority. */
  readonly attributes: Readonly<Record<string, string>>;
  readonly evidence: {
    readonly policy: string;
    readonly algorithm: string;
    readonly keyId: string | null;
    /** sha256 of the ID token: correlates without storing the token. */
    readonly tokenDigest: string;
    readonly nonceVerified: true;
    readonly pkce: boolean;
    readonly transactionId: string;
  };
}

/**
 * A provider credential the authority may need later (Apple: the refresh token, required to revoke the app's
 * authorization when a person deletes their account). Secret: handed to the authority's custody, never to the
 * application, never logged, never stored by the adapter.
 */
export interface ProviderGrant {
  readonly provider: string;
  readonly kind: "refresh_token";
  readonly value: string;
}

/** The parameters the provider sent to the redirect URI (query for Google, form_post body for Apple). */
export type CallbackParameters = Readonly<Record<string, string | undefined>>;

export interface AuthorizationRequestInput {
  readonly state: string;
  readonly nonce: string;
  /** PKCE S256 challenge, when the adapter uses PKCE. */
  readonly codeChallenge?: string;
  readonly redirectUri: string;
  readonly purpose: AuthenticationPurpose;
  readonly loginHint?: string;
}

/** What the adapter reads from the callback before the transaction is consumed. */
export interface ParsedCallback {
  readonly state: string | null;
  readonly code: string | null;
  /** The provider's error code (`access_denied`, `user_cancelled_authorize`, ...), when it sent one. */
  readonly error: string | null;
  /** Unsigned first-authorization profile data (Apple `user`), if any. */
  readonly unsignedProfile: AssertedProfile | null;
}

export interface VerifiedIdToken {
  readonly claims: Readonly<Record<string, unknown>>;
  readonly algorithm: string;
  readonly keyId: string | null;
  readonly tokenDigest: string;
}

export interface KeyHealth {
  readonly issuer: string;
  readonly jwksUri: string;
  readonly keyIds: readonly string[];
  readonly fetchedAt: string | null;
  readonly freshUntil: string | null;
  readonly refreshes: number;
  readonly lastError: string | null;
}

/** A provider adapter. Google and Apple implement it; provider specifics stay in their modules. */
export interface IdentityProviderAdapter {
  readonly id: string;
  readonly issuer: string;
  readonly policy: VerificationPolicy;
  /** The exact hosts the adapter contacts (egress allow-list). */
  readonly hosts: readonly string[];
  /** Whether the authorization request carries PKCE. */
  readonly pkce: boolean;
  /** Redirect URIs registered with the provider; any other is refused before a request is built. */
  readonly redirectUris: readonly string[];
  authorizationUrl(input: AuthorizationRequestInput): string;
  parseCallback(parameters: CallbackParameters): ParsedCallback;
  /** Exchanges the code (client authentication is the adapter's) and returns the ID token and any grant. */
  exchangeCode(input: { readonly code: string; readonly redirectUri: string; readonly codeVerifier?: string }): Promise<{ idToken: string; grant: ProviderGrant | null }>;
  /** Full ID token verification against the policy, the JWKS and the expected nonce. */
  verifyIdToken(idToken: string, expected: { readonly nonce: string; readonly now: Date }): Promise<VerifiedIdToken>;
  /** Maps verified claims (and unsigned first-authorization data) to the assertion's provider-independent fields. */
  assertionFields(verified: VerifiedIdToken, callback: ParsedCallback): Pick<IdentityAssertion, "email" | "profile" | "attributes">;
  /** Ends the app's authorization at the provider with a grant the authority kept; `not_supported` when there is none. */
  disconnect(grant: ProviderGrant | null): Promise<"revoked" | "not_supported" | "failed">;
  keyHealth(): KeyHealth;
}

// ── The authority side ─────────────────────────────────────────────────────────────────────────────

/**
 * The calls an identity authority must offer the flow. AuthBoundry is the authority; this interface states the
 * contract its connector boundary must meet (see IDENTITY_PROVIDER_CONTRACT.md for the mapping to AuthBoundry's
 * documented `ExternalIdentity` and its `provider_response` / `identity_link` operations). Nothing here is an
 * AuthBoundry API: the reference implementation in `/testing` exists to test the contract.
 */
export interface IdentityAuthority {
  /** `sign_in`: resolve the person by (tenant, issuer, subject); open a new session. */
  signIn(input: { readonly assertion: IdentityAssertion; readonly grant: ProviderGrant | null }): Promise<AuthoritySessionResult>;
  /** `link`: attach the asserted identity to the session's person. Requires a fresh session authentication. */
  link(input: { readonly sessionId: string; readonly assertion: IdentityAssertion; readonly grant: ProviderGrant | null }): Promise<AuthorityLinkResult>;
  /** `reauthenticate`: the asserted identity must belong to the session's person; refreshes the session's authentication time. */
  reauthenticate(input: { readonly sessionId: string; readonly assertion: IdentityAssertion }): Promise<AuthoritySessionResult>;
}

/** What an application receives: an authority session reference and the person, never provider credentials. */
export interface AuthoritySessionResult {
  readonly session: { readonly id: string; readonly personId: string; readonly tenantId: string; readonly authenticatedAt: string; readonly expiresAt: string };
  readonly person: { readonly id: string; readonly created: boolean };
  readonly identity: { readonly id: string; readonly provider: string; readonly created: boolean };
}

export interface AuthorityLinkResult {
  readonly person: { readonly id: string };
  readonly identity: { readonly id: string; readonly provider: string };
}
