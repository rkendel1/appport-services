/**
 * Sign in with Apple (REST, web), as Apple documents it (developer.apple.com, "Sign in with Apple REST API").
 *
 *   authorize  https://appleid.apple.com/auth/authorize   response_type=code, response_mode=form_post (required when
 *                                                         name or email is requested), scope "name email", state, nonce
 *   token      https://appleid.apple.com/auth/token       client_secret = an ES256 JWT signed with the team's
 *                                                         Sign in with Apple private key (see appleClientSecret)
 *   keys       https://appleid.apple.com/auth/keys        RS256 keys
 *   revoke     https://appleid.apple.com/auth/revoke      ends the app's authorization (account deletion)
 *   issuer     https://appleid.apple.com
 *
 * Apple specifics kept here, not in the shared model:
 *   - The callback is an HTTP POST (form_post). It also carries an `id_token`; it is ignored: the ID token used is the
 *     one from the token endpoint, obtained with the client secret.
 *   - `user` (name and e-mail as JSON) is sent only on the first authorization, and it is NOT signed. It becomes
 *     `profile.source = "first_authorization"`: display information the authority may keep, never identity.
 *   - E-mail may be a private relay address (`is_private_email`), may be absent on later sign-ins, and
 *     `email_verified` / `is_private_email` may be strings ("true"). Identity never depends on e-mail.
 *   - Apple documents no PKCE for this flow; the flow relies on the client secret, state and nonce.
 *   - Apple has no `prompt=login` / `max_age`: reauthentication freshness is judged from the token's auth_time / iat.
 */
import { importPKCS8, SignJWT } from "jose";

import { IdentityError, type AuthorizationRequestInput, type CallbackParameters, type IdentityProviderAdapter, type ParsedCallback, type ProviderGrant, type VerificationPolicy, type VerifiedIdToken } from "./contract.js";
import { assertRedirectUri, errorCode } from "./google.js";
import { guardedFetch, JwksCache, tokenResponse, verifyIdToken, type Fetch } from "./oidc.js";

export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_ENDPOINTS = Object.freeze({
  authorization: "https://appleid.apple.com/auth/authorize",
  token: "https://appleid.apple.com/auth/token",
  jwks: "https://appleid.apple.com/auth/keys",
  revoke: "https://appleid.apple.com/auth/revoke"
});
export const APPLE_HOSTS = Object.freeze(["appleid.apple.com"]);
export const APPLE_PRIVATE_RELAY_DOMAIN = "privaterelay.appleid.com";
/** Apple's limit on a client secret's lifetime (6 months). */
export const APPLE_MAX_CLIENT_SECRET_SECONDS = 15_777_000;

export const APPLE_POLICY_V1: VerificationPolicy = Object.freeze({
  id: "apple-siwa/1",
  issuers: Object.freeze([APPLE_ISSUER]),
  algorithms: Object.freeze(["RS256"]),
  clockToleranceSeconds: 60,
  maxTokenAgeSeconds: 600,
  reauthenticationMaxAgeSeconds: 300
});

export interface AppleClientSecretInput {
  readonly teamId: string;
  /** The Services ID (web) or bundle id: the `client_id`. */
  readonly clientId: string;
  /** The Sign in with Apple key's id (10 characters), sent as the JWT `kid`. */
  readonly keyId: string;
  /** The `.p8` private key (PKCS #8 PEM, P-256). */
  readonly privateKey: string;
  readonly now: number;
  /** Default 3600; at most APPLE_MAX_CLIENT_SECRET_SECONDS. */
  readonly ttlSeconds?: number;
}

/**
 * Apple's client secret: a JWT, ES256, header `{ alg: ES256, kid }`, claims `iss` = team id, `iat`, `exp`,
 * `aud` = https://appleid.apple.com, `sub` = client id. Signed with jose; no custom signing.
 */
export async function appleClientSecret(input: AppleClientSecretInput): Promise<{ value: string; expiresAt: number }> {
  const ttl = input.ttlSeconds ?? 3600;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > APPLE_MAX_CLIENT_SECRET_SECONDS) throw new TypeError(`ttlSeconds must be 60..${APPLE_MAX_CLIENT_SECRET_SECONDS}`);
  if (!/^[A-Z0-9]{10}$/.test(input.teamId)) throw new TypeError("teamId must be Apple's 10-character team id");
  if (!/^[A-Z0-9]{10}$/.test(input.keyId)) throw new TypeError("keyId must be Apple's 10-character key id");
  const key = await importPKCS8(input.privateKey, "ES256");
  const iat = Math.floor(input.now / 1000);
  const value = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: input.keyId })
    .setIssuer(input.teamId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ttl)
    .setAudience(APPLE_ISSUER)
    .setSubject(input.clientId)
    .sign(key);
  return { value, expiresAt: (iat + ttl) * 1000 };
}

export interface AppleIdentityOptions {
  readonly teamId: string;
  readonly clientId: string;
  readonly keyId: string;
  /** Resolves the `.p8` private key from the authority's custody at use; never stored in configuration. */
  readonly privateKey: () => Promise<string>;
  readonly redirectUris: readonly string[];
  /** Default `["name", "email"]`. */
  readonly scopes?: readonly ("name" | "email")[];
  readonly policy?: VerificationPolicy;
  readonly transport?: Fetch;
  readonly now?: () => number;
  /** Client secret lifetime. Default 3600 s; regenerated a minute before it expires. */
  readonly clientSecretTtlSeconds?: number;
}

const truthy = (value: unknown) => value === true || value === "true";

export function appleIdentityProvider(options: AppleIdentityOptions): IdentityProviderAdapter {
  if (!options.clientId) throw new TypeError("clientId is required");
  for (const uri of options.redirectUris) {
    assertRedirectUri(uri);
    // Apple requires registered https return URLs (no loopback http).
    if (!uri.startsWith("https://")) throw new TypeError("Apple requires https redirect URIs");
  }
  const now = options.now ?? Date.now;
  const scopes = options.scopes ?? ["name", "email"];
  const policy = options.policy ?? APPLE_POLICY_V1;
  const http = guardedFetch(APPLE_HOSTS, options.transport);
  const jwks = new JwksCache({ issuer: APPLE_ISSUER, jwksUri: APPLE_ENDPOINTS.jwks, http, now });
  let cached: { value: string; expiresAt: number } | null = null;
  const clientSecret = async () => {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.value;
    cached = await appleClientSecret({ teamId: options.teamId, clientId: options.clientId, keyId: options.keyId, privateKey: await options.privateKey(), now: now(), ...(options.clientSecretTtlSeconds ? { ttlSeconds: options.clientSecretTtlSeconds } : {}) });
    return cached.value;
  };

  return Object.freeze<IdentityProviderAdapter>({
    id: "apple",
    issuer: APPLE_ISSUER,
    policy,
    hosts: APPLE_HOSTS,
    pkce: false,
    redirectUris: Object.freeze([...options.redirectUris]),

    authorizationUrl(input: AuthorizationRequestInput): string {
      const url = new URL(APPLE_ENDPOINTS.authorization);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      if (scopes.length) {
        url.searchParams.set("scope", scopes.join(" "));
        url.searchParams.set("response_mode", "form_post");
      } else url.searchParams.set("response_mode", "query");
      url.searchParams.set("state", input.state);
      url.searchParams.set("nonce", input.nonce);
      return url.toString();
    },

    parseCallback(parameters: CallbackParameters): ParsedCallback {
      let unsignedProfile: ParsedCallback["unsignedProfile"] = null;
      if (typeof parameters.user === "string" && parameters.user.length <= 4096) {
        try {
          const user = JSON.parse(parameters.user) as { name?: { firstName?: unknown; lastName?: unknown } };
          const given = typeof user.name?.firstName === "string" ? user.name.firstName.slice(0, 200) : undefined;
          const family = typeof user.name?.lastName === "string" ? user.name.lastName.slice(0, 200) : undefined;
          if (given || family) {
            unsignedProfile = { ...(given ? { givenName: given } : {}), ...(family ? { familyName: family } : {}), name: [given, family].filter(Boolean).join(" "), source: "first_authorization" };
          }
        } catch {
          // Unsigned and optional: an unreadable `user` is ignored, never fatal.
        }
      }
      return { state: parameters.state ?? null, code: parameters.code ?? null, error: errorCode(parameters.error), unsignedProfile };
    },

    async exchangeCode(input) {
      const body = new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri, client_id: options.clientId, client_secret: await clientSecret() });
      const answer = await tokenResponse(await http(APPLE_ENDPOINTS.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: body.toString() }));
      if (typeof answer.id_token !== "string") throw new IdentityError("id_token_missing", "Apple answered without an ID token");
      // The refresh token is the only handle for revoking the authorization later (account deletion): it goes to the
      // authority's custody. The access token is not kept.
      const grant: ProviderGrant | null = typeof answer.refresh_token === "string" && answer.refresh_token ? { provider: "apple", kind: "refresh_token", value: answer.refresh_token } : null;
      return { idToken: answer.id_token, grant };
    },

    verifyIdToken: (idToken, expected) => verifyIdToken(idToken, { policy, jwks, audience: options.clientId, nonce: expected.nonce, now: expected.now }),

    assertionFields(verified: VerifiedIdToken, callback: ParsedCallback) {
      const c = verified.claims;
      const address = typeof c.email === "string" && c.email ? c.email.toLowerCase() : null;
      const relay = truthy(c.is_private_email) || (address?.endsWith(`@${APPLE_PRIVATE_RELAY_DOMAIN}`) ?? false);
      const attributes: Record<string, string> = {};
      if (typeof c.real_user_status === "number" && [0, 1, 2].includes(c.real_user_status)) attributes["apple.real_user_status"] = String(c.real_user_status);
      return {
        email: address ? { address, verified: truthy(c.email_verified), privateRelay: relay } : null,
        profile: callback.unsignedProfile,
        attributes: Object.freeze(attributes)
      };
    },

    async disconnect(grant: ProviderGrant | null) {
      if (!grant || grant.provider !== "apple") return "not_supported" as const;
      try {
        const body = new URLSearchParams({ client_id: options.clientId, client_secret: await clientSecret(), token: grant.value, token_type_hint: "refresh_token" });
        const response = await http(APPLE_ENDPOINTS.revoke, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
        return response.status === 200 ? "revoked" as const : "failed" as const;
      } catch {
        return "failed" as const;
      }
    },

    keyHealth: () => jwks.health()
  });
}
