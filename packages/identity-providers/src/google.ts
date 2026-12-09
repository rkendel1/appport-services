/**
 * Sign in with Google: OpenID Connect authorization code flow with PKCE, as Google documents it
 * (developers.google.com/identity/openid-connect/openid-connect).
 *
 *   authorize  https://accounts.google.com/o/oauth2/v2/auth   scope "openid email profile", state, nonce, PKCE S256
 *   token      https://oauth2.googleapis.com/token            client_secret_post; the answer's id_token is verified
 *   keys       https://www.googleapis.com/oauth2/v3/certs      RS256 keys, rotated by Google (Cache-Control max-age)
 *   issuer     https://accounts.google.com (Google also issues `accounts.google.com`: both are accepted, nothing else)
 *
 * Identity only: no offline access is requested, the access token Google returns is discarded, and no Google API
 * scope is ever requested here. Google Calendar (or any API) access is a separate AppPort Services connection.
 * Identity is (issuer, sub); `email` / `email_verified` / `hd` are attributes.
 */
import { IdentityError, type AuthorizationRequestInput, type CallbackParameters, type IdentityProviderAdapter, type ParsedCallback, type VerificationPolicy, type VerifiedIdToken } from "./contract.js";
import { guardedFetch, JwksCache, tokenResponse, verifyIdToken, type Fetch } from "./oidc.js";

export const GOOGLE_ISSUER = "https://accounts.google.com";
export const GOOGLE_ENDPOINTS = Object.freeze({
  authorization: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  jwks: "https://www.googleapis.com/oauth2/v3/certs"
});
export const GOOGLE_HOSTS = Object.freeze(["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"]);

export const GOOGLE_POLICY_V1: VerificationPolicy = Object.freeze({
  id: "google-oidc/1",
  issuers: Object.freeze([GOOGLE_ISSUER, "accounts.google.com"]),
  algorithms: Object.freeze(["RS256"]),
  clockToleranceSeconds: 60,
  maxTokenAgeSeconds: 600,
  reauthenticationMaxAgeSeconds: 300
});

export interface GoogleIdentityOptions {
  readonly clientId: string;
  /** Resolves the OAuth client secret from the authority's custody at use; never stored in configuration. */
  readonly clientSecret: () => Promise<string>;
  readonly redirectUris: readonly string[];
  /** Default `["openid", "email", "profile"]`; `openid` is always included. Never an API scope. */
  readonly scopes?: readonly string[];
  /** Restrict to a Google Workspace domain: the `hd` claim must equal it (and the request carries `hd`). */
  readonly hostedDomain?: string;
  readonly policy?: VerificationPolicy;
  /** The network transport (a simulator in tests); requests are still checked against GOOGLE_HOSTS. */
  readonly transport?: Fetch;
  readonly now?: () => number;
}

const IDENTITY_SCOPES = new Set(["openid", "email", "profile"]);

export function googleIdentityProvider(options: GoogleIdentityOptions): IdentityProviderAdapter {
  if (!options.clientId) throw new TypeError("clientId is required");
  for (const uri of options.redirectUris) assertRedirectUri(uri);
  const scopes = [...new Set(["openid", ...(options.scopes ?? ["email", "profile"])])];
  for (const scope of scopes) {
    if (!IDENTITY_SCOPES.has(scope)) throw new TypeError(`Scope ${scope} is not an identity scope: API access belongs to an AppPort Services connection`);
  }
  const policy = options.policy ?? GOOGLE_POLICY_V1;
  const http = guardedFetch(GOOGLE_HOSTS, options.transport);
  const jwks = new JwksCache({ issuer: GOOGLE_ISSUER, jwksUri: GOOGLE_ENDPOINTS.jwks, http, ...(options.now ? { now: options.now } : {}) });

  return Object.freeze<IdentityProviderAdapter>({
    id: "google",
    issuer: GOOGLE_ISSUER,
    policy,
    hosts: GOOGLE_HOSTS,
    pkce: true,
    redirectUris: Object.freeze([...options.redirectUris]),

    authorizationUrl(input: AuthorizationRequestInput): string {
      const url = new URL(GOOGLE_ENDPOINTS.authorization);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", input.state);
      url.searchParams.set("nonce", input.nonce);
      if (input.codeChallenge) {
        url.searchParams.set("code_challenge", input.codeChallenge);
        url.searchParams.set("code_challenge_method", "S256");
      }
      // Linking and reauthentication need a fresh authentication: Google prompts again and reports auth_time.
      if (input.purpose !== "sign_in") {
        url.searchParams.set("prompt", "login");
        url.searchParams.set("max_age", "0");
      }
      if (options.hostedDomain) url.searchParams.set("hd", options.hostedDomain);
      if (input.loginHint) url.searchParams.set("login_hint", input.loginHint);
      return url.toString();
    },

    parseCallback(parameters: CallbackParameters): ParsedCallback {
      return { state: parameters.state ?? null, code: parameters.code ?? null, error: errorCode(parameters.error), unsignedProfile: null };
    },

    async exchangeCode(input) {
      const body = new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri, client_id: options.clientId, client_secret: await options.clientSecret() });
      if (input.codeVerifier) body.set("code_verifier", input.codeVerifier);
      const answer = await tokenResponse(await http(GOOGLE_ENDPOINTS.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: body.toString() }));
      if (typeof answer.id_token !== "string") throw new IdentityError("id_token_missing", "Google answered without an ID token (is the openid scope configured?)");
      // The access token (and any refresh token) is not kept: identity needs none.
      return { idToken: answer.id_token, grant: null };
    },

    async verifyIdToken(idToken, expected) {
      const verified = await verifyIdToken(idToken, { policy, jwks, audience: options.clientId, nonce: expected.nonce, now: expected.now });
      if (options.hostedDomain && verified.claims.hd !== options.hostedDomain) throw new IdentityError("hosted_domain_mismatch", "The Google account is not in the required Workspace domain");
      return verified;
    },

    assertionFields(verified: VerifiedIdToken) {
      const c = verified.claims;
      const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
      const email = str(c.email);
      const profile = {
        ...(str(c.name) ? { name: str(c.name)! } : {}), ...(str(c.given_name) ? { givenName: str(c.given_name)! } : {}),
        ...(str(c.family_name) ? { familyName: str(c.family_name)! } : {}), ...(str(c.picture) ? { picture: str(c.picture)! } : {}),
        ...(str(c.locale) ? { locale: str(c.locale)! } : {})
      };
      return {
        email: email ? { address: email.toLowerCase(), verified: c.email_verified === true, privateRelay: false } : null,
        profile: Object.keys(profile).length ? { ...profile, source: "id_token" as const } : null,
        attributes: Object.freeze({ ...(str(c.hd) ? { "google.hd": str(c.hd)! } : {}) })
      };
    },

    async disconnect() {
      // No Google grant is held for identity (no offline access, the access token is discarded): nothing to revoke.
      return "not_supported" as const;
    },

    keyHealth: () => jwks.health()
  });
}

export function assertRedirectUri(uri: string): void {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new TypeError(`Redirect URI ${JSON.stringify(uri)} is not a URL`);
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
  if (url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) throw new TypeError(`Redirect URI ${uri} must be https (http only on loopback) without a fragment`);
}

export function errorCode(value: string | undefined): string | null {
  if (value === undefined) return null;
  return /^[a-z_]{1,64}$/.test(value) ? value : "provider_error";
}
