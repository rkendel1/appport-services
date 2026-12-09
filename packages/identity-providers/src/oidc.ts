/**
 * Shared OpenID Connect verification: egress-guarded HTTP, discovery, JWKS management and ID token verification.
 *
 * The cryptography is `jose` (JWS verification, JWK import); nothing here parses or checks a signature itself. What
 * this module adds is policy: which issuers, algorithms and keys are acceptable, how keys are cached and rotated, and
 * how a failure is classified. No claim is read from a token before its signature has been verified.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { createLocalJWKSet, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

import { IdentityError, type KeyHealth, type VerificationPolicy, type VerifiedIdToken } from "./contract.js";

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

const MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * A fetch that reaches only `hosts`, over HTTPS, with a timeout and a size bound, and never follows redirects.
 * Tests pass a simulator as `transport`; the URLs (and so the allow-list check) stay the provider's real ones.
 */
export function guardedFetch(hosts: readonly string[], transport: Fetch = fetch as unknown as Fetch, timeoutMs = 10_000): Fetch {
  const allowed = new Set(hosts);
  return async (url, init = {}) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new IdentityError("egress_denied", "Not a URL");
    }
    if (parsed.protocol !== "https:" || !allowed.has(parsed.hostname) || parsed.username || parsed.password) {
      throw new IdentityError("egress_denied", `Requests to ${parsed.protocol}//${parsed.hostname} are not allowed for this provider`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await transport(url, { ...init, signal: controller.signal, redirect: "manual" } as never);
      if (response.status >= 300 && response.status < 400) throw new IdentityError("provider_unavailable", "The provider answered a redirect; redirects are not followed");
      const length = Number(response.headers.get("content-length") ?? "0");
      if (length > MAX_RESPONSE_BYTES) throw new IdentityError("provider_unavailable", "The provider's answer is too large");
      return response;
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError("provider_unavailable", controller.signal.aborted ? "The provider did not answer in time" : "The provider could not be reached");
    } finally {
      clearTimeout(timer);
    }
  };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new IdentityError("provider_unavailable", "The provider's answer is too large");
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // classified below
  }
  throw new IdentityError("provider_unavailable", "The provider's answer is not a JSON object");
}

export interface OpenIdConfiguration {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri: string;
  readonly [name: string]: unknown;
}

/**
 * OpenID Connect Discovery 1.0: fetches `<issuer>/.well-known/openid-configuration` and requires its `issuer` to equal
 * the configured issuer exactly (§4.3), so a document from another issuer can never be used for this one.
 */
export async function discoverOpenIdConfiguration(issuer: string, http: Fetch): Promise<OpenIdConfiguration> {
  const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  const response = await http(url, { headers: { accept: "application/json" } });
  if (response.status !== 200) throw new IdentityError("provider_unavailable", `Discovery answered HTTP ${response.status}`);
  const document = await readJson(response);
  if (document.issuer !== issuer) throw new IdentityError("discovery_mismatch", "The discovery document names another issuer");
  for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (typeof document[field] !== "string" || !String(document[field]).startsWith("https://")) throw new IdentityError("discovery_mismatch", `The discovery document has no https ${field}`);
  }
  return document as unknown as OpenIdConfiguration;
}

export interface JwksCacheOptions {
  readonly issuer: string;
  readonly jwksUri: string;
  readonly http: Fetch;
  readonly now?: () => number;
  /** Used when the provider sends no Cache-Control max-age. Default 1 hour. */
  readonly defaultTtlSeconds?: number;
  /** Upper bound on a provider's max-age. Default 24 hours. */
  readonly maxTtlSeconds?: number;
  /** A token naming an unknown key refreshes the set at most this often. Default 60 seconds. */
  readonly minRefreshIntervalSeconds?: number;
  /** After a failed refresh, the last good set is used for at most this long past its freshness. Default 6 hours. */
  readonly staleIfErrorSeconds?: number;
}

/**
 * A provider's signing keys. Fetched on first use; kept until the provider's Cache-Control max-age; refreshed early
 * when a token names a key id the set does not have (rotation), but not more often than `minRefreshIntervalSeconds`
 * (a stream of tokens with invented key ids cannot make it hammer the provider). Keys removed by the provider stop
 * verifying at the next refresh.
 */
export class JwksCache {
  readonly #options: Required<Omit<JwksCacheOptions, "now">> & { now: () => number };
  #keys: JSONWebKeySet | null = null;
  #fetchedAt: number | null = null;
  #freshUntil = 0;
  #lastAttempt = -Infinity;
  #refreshes = 0;
  #lastError: string | null = null;
  #inflight: Promise<void> | null = null;

  constructor(options: JwksCacheOptions) {
    this.#options = {
      defaultTtlSeconds: 3600, maxTtlSeconds: 86_400, minRefreshIntervalSeconds: 60, staleIfErrorSeconds: 6 * 3600, now: Date.now, ...options
    } as never;
  }

  /** The current key set, refreshed when stale, or (`kid` unknown) when the provider may have rotated. */
  async keySet(kid: string | null): Promise<JSONWebKeySet> {
    const now = this.#options.now();
    const known = kid !== null && this.#keys?.keys.some((key) => key.kid === kid);
    const stale = !this.#keys || now >= this.#freshUntil;
    const mayRefresh = now - this.#lastAttempt >= this.#options.minRefreshIntervalSeconds * 1000;
    if (stale || (!known && mayRefresh)) {
      try {
        await this.refresh();
      } catch (error) {
        // Keep verifying with the last good set for a bounded time; never without one.
        if (!this.#keys || now >= this.#freshUntil + this.#options.staleIfErrorSeconds * 1000) throw error;
      }
    }
    return this.#keys!;
  }

  async refresh(): Promise<void> {
    if (this.#inflight) return this.#inflight;
    this.#inflight = (async () => {
      this.#lastAttempt = this.#options.now();
      try {
        const response = await this.#options.http(this.#options.jwksUri, { headers: { accept: "application/json" } });
        if (response.status !== 200) throw new IdentityError("provider_unavailable", `The key set answered HTTP ${response.status}`);
        const maxAge = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1];
        const document = await readJson(response);
        if (!Array.isArray(document.keys)) throw new IdentityError("provider_unavailable", "The key set has no keys");
        // Only public signing keys with an id: private parts or symmetric keys in a JWKS are refused outright.
        const keys = (document.keys as Record<string, unknown>[]).filter((key) => key && typeof key === "object" && typeof key.kid === "string" && (key.use === undefined || key.use === "sig"));
        if (keys.some((key) => "d" in key || key.kty === "oct")) throw new IdentityError("provider_unavailable", "The key set contains private or symmetric keys");
        const ttl = Math.min(maxAge ? Number(maxAge) : this.#options.defaultTtlSeconds, this.#options.maxTtlSeconds);
        this.#keys = { keys: keys as never };
        this.#fetchedAt = this.#options.now();
        this.#freshUntil = this.#fetchedAt + ttl * 1000;
        this.#refreshes += 1;
        this.#lastError = null;
      } catch (error) {
        this.#lastError = error instanceof IdentityError ? error.code : "provider_unavailable";
        throw error instanceof IdentityError ? error : new IdentityError("provider_unavailable", "The key set could not be fetched");
      } finally {
        this.#inflight = null;
      }
    })();
    return this.#inflight;
  }

  health(): KeyHealth {
    return {
      issuer: this.#options.issuer,
      jwksUri: this.#options.jwksUri,
      keyIds: (this.#keys?.keys ?? []).map((key) => String(key.kid)),
      fetchedAt: this.#fetchedAt === null ? null : new Date(this.#fetchedAt).toISOString(),
      freshUntil: this.#fetchedAt === null ? null : new Date(this.#freshUntil).toISOString(),
      refreshes: this.#refreshes,
      lastError: this.#lastError
    };
  }
}

/** Constant-time string equality (for nonces). */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

export const tokenDigest = (token: string) => createHash("sha256").update(token, "utf8").digest("base64url");

/**
 * Verifies an ID token: header algorithm on the policy's list, key from the issuer's JWKS, signature (jose), issuer,
 * audience, expiry and not-before with the policy's tolerance, issued-at not older than the policy allows, `sub`
 * present, nonce equal to the transaction's, and (several audiences) `azp` equal to the client id.
 */
export async function verifyIdToken(token: string, input: {
  readonly policy: VerificationPolicy;
  readonly jwks: JwksCache;
  readonly audience: string;
  readonly nonce: string;
  readonly now: Date;
}): Promise<VerifiedIdToken> {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token) || token.length > 16_384) {
    throw new IdentityError("id_token_malformed", "The ID token is not a compact JWS");
  }
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new IdentityError("id_token_malformed", "The ID token header cannot be read");
  }
  const algorithm = typeof header.alg === "string" ? header.alg : "";
  if (!input.policy.algorithms.includes(algorithm)) throw new IdentityError("algorithm_not_allowed", `Algorithm ${algorithm || "(none)"} is not allowed by ${input.policy.id}`);
  const kid = typeof header.kid === "string" ? header.kid : null;
  const keySet = await input.jwks.keySet(kid);
  if (kid !== null && !keySet.keys.some((key) => key.kid === kid)) throw new IdentityError("unknown_key", "The ID token is signed with a key the issuer does not publish");

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, createLocalJWKSet(keySet), {
      algorithms: [...input.policy.algorithms],
      issuer: [...input.policy.issuers],
      audience: input.audience,
      clockTolerance: input.policy.clockToleranceSeconds,
      maxTokenAge: input.policy.maxTokenAgeSeconds,
      currentDate: input.now,
      requiredClaims: ["iss", "sub", "aud", "exp", "iat"]
    }));
  } catch (error) {
    throw classify(error);
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255) throw new IdentityError("subject_missing", "The ID token has no usable subject");
  // OIDC Core §3.1.3.7: with several audiences, azp must be present and be this client.
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== input.audience) throw new IdentityError("authorized_party_mismatch", "The ID token was issued to another party");
  if (payload.azp !== undefined && payload.azp !== input.audience) throw new IdentityError("authorized_party_mismatch", "The ID token was issued to another party");
  if (typeof payload.nonce !== "string" || !safeEqual(payload.nonce, input.nonce)) throw new IdentityError("nonce_mismatch", "The ID token's nonce is not this transaction's");
  return { claims: Object.freeze({ ...payload }), algorithm, keyId: kid, tokenDigest: tokenDigest(token) };
}

function classify(error: unknown): IdentityError {
  if (error instanceof IdentityError) return error;
  if (error instanceof joseErrors.JWSSignatureVerificationFailed) return new IdentityError("signature_invalid", "The ID token's signature does not verify");
  if (error instanceof joseErrors.JWKSNoMatchingKey || error instanceof joseErrors.JWKSMultipleMatchingKeys) return new IdentityError("unknown_key", "No single published key matches the ID token");
  if (error instanceof joseErrors.JOSEAlgNotAllowed) return new IdentityError("algorithm_not_allowed", "The ID token's algorithm is not allowed");
  // jose reports maxTokenAge as JWTExpired on the `iat` claim: that is "too old", not "expired".
  if (error instanceof joseErrors.JWTExpired) return error.claim === "iat" ? new IdentityError("token_too_old", "The ID token was issued too long ago") : new IdentityError("token_expired", "The ID token has expired");
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    switch (error.claim) {
      case "iss": return new IdentityError("issuer_mismatch", "The ID token was issued by another issuer");
      case "aud": return new IdentityError("audience_mismatch", "The ID token is for another audience");
      case "nbf": return new IdentityError("token_not_yet_valid", "The ID token is not yet valid");
      case "iat": return new IdentityError("token_too_old", "The ID token is too old or issued in the future");
      default: return new IdentityError("id_token_malformed", `The ID token's ${error.claim} claim is invalid`);
    }
  }
  if (error instanceof joseErrors.JWTInvalid || error instanceof joseErrors.JWSInvalid || error instanceof joseErrors.JOSENotSupported) {
    return new IdentityError("id_token_malformed", "The ID token is invalid");
  }
  return new IdentityError("id_token_malformed", "The ID token could not be verified");
}

/** Reads a token endpoint answer as JSON; never echoes it. */
export async function tokenResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 429 || response.status >= 500) throw new IdentityError("provider_unavailable", `The token endpoint answered HTTP ${response.status}`);
  const body = await readJson(response).catch(() => null);
  if (response.status !== 200 || !body) {
    const code = typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : `http_${response.status}`;
    throw new IdentityError("token_exchange_failed", `The provider refused the authorization code (${code})`, { providerError: code });
  }
  return body;
}

export const isoSeconds = (seconds: unknown): string | null => (typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null);
