/**
 * OAuth 2.0 authorization-code grant with PKCE, as the integration host runs it.
 *
 * Standards only: RFC 6749 (§4.1 code grant, §6 refresh, §2.3.1 client authentication), RFC 7636
 * (PKCE, `S256` only: `plain` is never sent), RFC 7009 (token revocation). Nothing here invents a
 * protocol or a cryptographic construction: state and verifiers are 256 random bits from the platform
 * CSPRNG, the challenge is base64url(SHA-256(verifier)), and only a SHA-256 digest of `state` is stored.
 *
 * Every function here is deterministic given its inputs and a `send`, so the protocol is tested apart
 * from storage and authorization.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { OAuth2Strategy } from '@appport/core';

import type { ConnectionAccount, OAuthClientConfiguration } from './models.js';

export interface OAuthHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface OAuthHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | string;
}

export type OAuthSend = (request: OAuthHttpRequest) => Promise<OAuthHttpResponse>;

/** Parameters the host always controls in an authorization request. */
const RESERVED_AUTHORIZE_PARAMS = new Set(['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']);

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/** 256 random bits, base64url: an OAuth `state` or a PKCE `code_verifier` (43 characters, RFC 7636 §4.1). */
export function randomToken(): string {
  return base64url(randomBytes(32));
}

export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

/** The stored lookup key of a `state`: the state itself is never stored. */
export function stateDigest(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}

/**
 * What a provider's OAuth does differently from RFC 6749 / RFC 7009. A provider package exports it (it is protocol
 * fact, not application configuration) and the host registration passes it as `oauthProfile`. Every member is
 * optional; absent members mean the RFC behavior. The profile never sees the client secret: it shapes requests and
 * reads answers, and the host keeps every credential in custody.
 */
export interface OAuthProtocolProfile {
  /**
   * The authorization-request parameters that carry `scopes` for a connection of `ownerKind`. Default
   * `{ scope: scopes.join(' ') }`. (Slack: bot scopes in `scope`, user scopes in `user_scope`, comma-separated.)
   */
  scopeParameters?(scopes: readonly string[], context: { readonly ownerKind: 'application' | 'person' }): Readonly<Record<string, string>>;
  /** Reads a token-endpoint answer (authorization code or refresh). Default `parseTokenResponse`. Must never echo the body. */
  parseTokenResponse?(response: OAuthHttpResponse, context: { readonly ownerKind: 'application' | 'person'; readonly grant: 'authorization_code' | 'refresh_token' }, now: Date): TokenEndpointResult;
  /**
   * Revocation for a provider without an RFC 7009 endpoint: the request that revokes this connection's grant. The host
   * attaches nothing; the token travels only in this request, to the profile's own URL. Absent (and no `revokeUrl`):
   * revocation is `not_supported`.
   */
  revocation?: {
    request(tokens: { readonly accessToken: string; readonly refreshToken?: string }): OAuthHttpRequest;
    succeeded(response: OAuthHttpResponse): boolean;
  };
  /**
   * The provider may answer a new authorization with a token another connection already holds (Slack reissues a
   * workspace's bot token on reinstall). A grant the host refuses (scope expansion) is then discarded, never revoked:
   * revoking it would break the other connection.
   */
  readonly sharedGrants?: boolean;
}

/** The URL the person's browser is sent to. */
export function authorizationUrl(strategy: OAuth2Strategy, client: OAuthClientConfiguration, input: { readonly state: string; readonly codeVerifier: string; readonly scopes: readonly string[]; readonly scopeParameters?: Readonly<Record<string, string>> }): string {
  const url = new URL(strategy.authorizeUrl);
  for (const [name, value] of Object.entries(client.authorizationParameters ?? {})) {
    if (RESERVED_AUTHORIZE_PARAMS.has(name)) throw new TypeError(`authorizationParameters may not set ${name}: the host sets it`);
    url.searchParams.set(name, value);
  }
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', client.redirectUri);
  if (input.scopeParameters) {
    for (const [name, value] of Object.entries(input.scopeParameters)) {
      if (RESERVED_AUTHORIZE_PARAMS.has(name) && name !== 'scope') throw new TypeError(`scopeParameters may not set ${name}`);
      if (value) url.searchParams.set(name, value);
    }
  } else if (input.scopes.length) url.searchParams.set('scope', input.scopes.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', pkceChallenge(input.codeVerifier));
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** A token endpoint request with the client authenticated as the strategy says (RFC 6749 §2.3.1). */
export function tokenEndpointRequest(url: string, strategy: OAuth2Strategy, client: OAuthClientConfiguration, clientSecret: string | undefined, params: Readonly<Record<string, string>>): OAuthHttpRequest {
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  switch (strategy.clientAuthentication) {
    case 'client_secret_basic': {
      if (!clientSecret) throw new TypeError('client_secret_basic needs a client secret');
      // RFC 6749 §2.3.1: id and secret are form-urlencoded before Basic encoding.
      const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(clientSecret)}`;
      headers.Authorization = `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
      break;
    }
    case 'client_secret_post':
      if (!clientSecret) throw new TypeError('client_secret_post needs a client secret');
      form.set('client_id', client.clientId);
      form.set('client_secret', clientSecret);
      break;
    case 'none':
      form.set('client_id', client.clientId);
      break;
  }
  return { url, method: 'POST', headers, body: form.toString() };
}

/** Tokens as the host keeps them in custody (never in FeltDB). */
export interface OAuthTokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** ISO 8601, from `expires_in`. */
  readonly expiresAt?: string;
  /** Granted scopes, when the provider reported them. */
  readonly scopes?: readonly string[];
}

export type TokenEndpointResult =
  | { readonly ok: true; readonly tokens: OAuthTokens; readonly account?: ConnectionAccount }
  /**
   * `rejected`: the grant is no longer valid (`invalid_grant`); only the person can fix it.
   * `client`: the application's client configuration is wrong (`invalid_client`, `unauthorized_client`, ...).
   * `temporary`: the endpoint failed or throttled (5xx, 429, network); nothing changed.
   * `malformed`: the answer was not a valid token response.
   */
  | { readonly ok: false; readonly kind: 'rejected' | 'client' | 'temporary' | 'malformed'; readonly error: string; readonly retryAfterMs?: number };

const CLIENT_ERRORS = new Set(['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'invalid_request']);

/** Classify a token endpoint answer (RFC 6749 §5.1, §5.2). Never echoes the body. */
export function parseTokenResponse(response: OAuthHttpResponse, now: Date): TokenEndpointResult {
  const text = typeof response.body === 'string' ? response.body : response.body.toString('utf8');
  let json: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    // Some endpoints answer errors as text; classified by status below.
  }
  if (response.status === 429 || response.status >= 500) {
    return { ok: false, kind: 'temporary', error: response.status === 429 ? 'rate_limited' : 'server_error', ...retryAfter(response.headers) };
  }
  if (response.status >= 400) {
    const error = typeof json?.error === 'string' && /^[a-z_]{1,64}$/.test(json.error) ? json.error : `http_${response.status}`;
    if (error === 'invalid_grant') return { ok: false, kind: 'rejected', error };
    return { ok: false, kind: CLIENT_ERRORS.has(error) || response.status === 401 ? 'client' : 'rejected', error };
  }
  if (!json || typeof json.access_token !== 'string' || !json.access_token) return { ok: false, kind: 'malformed', error: 'missing_access_token' };
  if (typeof json.token_type !== 'string' || json.token_type.toLowerCase() !== 'bearer') return { ok: false, kind: 'malformed', error: 'unsupported_token_type' };
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : typeof json.expires_in === 'string' ? Number(json.expires_in) : undefined;
  const tokens: OAuthTokens = {
    accessToken: json.access_token,
    ...(typeof json.refresh_token === 'string' && json.refresh_token ? { refreshToken: json.refresh_token } : {}),
    ...(expiresIn !== undefined && Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() } : {}),
    ...(typeof json.scope === 'string' ? { scopes: splitScopes(json.scope) } : {}),
  };
  return { ok: true, tokens };
}

export function splitScopes(scope: string): string[] {
  return [...new Set(scope.split(/[\s,]+/).filter(Boolean))];
}

/** Scopes granted that were neither requested nor explicitly accepted: a grant with any of these is refused. */
export function unrequestedScopes(granted: readonly string[], requested: readonly string[], accepted: readonly string[] = []): string[] {
  const allowed = new Set([...requested, ...accepted]);
  return granted.filter((scope) => !allowed.has(scope));
}

function retryAfter(headers: Readonly<Record<string, string>>): { retryAfterMs?: number } {
  const value = headers['retry-after'];
  if (!value) return {};
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return { retryAfterMs: Math.round(seconds * 1000) };
  const at = Date.parse(value);
  return Number.isNaN(at) ? {} : { retryAfterMs: Math.max(0, at - Date.now()) };
}

// ── Credential material ─────────────────────────────────────────────────────────────────────────
// What the host's custody holds for a connection, serialized as JSON. Only this module reads or writes it.

export type ConnectionMaterial =
  | { readonly v: 1; readonly kind: 'oauth2-pending'; readonly codeVerifier: string }
  | { readonly v: 1; readonly kind: 'oauth2'; readonly accessToken: string; readonly refreshToken?: string; readonly expiresAt?: string }
  | { readonly v: 1; readonly kind: 'apiKey'; readonly value: string }
  | { readonly v: 1; readonly kind: 'custom'; readonly value: string };

export function encodeMaterial(material: ConnectionMaterial): string {
  return JSON.stringify(material);
}

/** Decode material from custody. A malformed value is refused without repeating it. */
export function decodeMaterial(value: unknown): ConnectionMaterial {
  if (typeof value !== 'string') throw new TypeError('Connection material has an unexpected shape');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError('Connection material is not readable');
  }
  const material = parsed as Partial<ConnectionMaterial> & Record<string, unknown>;
  if (!material || material.v !== 1) throw new TypeError('Connection material has an unknown version');
  switch (material.kind) {
    case 'oauth2-pending':
      if (typeof material.codeVerifier === 'string') return material as ConnectionMaterial;
      break;
    case 'oauth2':
      if (typeof material.accessToken === 'string') return material as ConnectionMaterial;
      break;
    case 'apiKey':
    case 'custom':
      if (typeof material.value === 'string') return material as ConnectionMaterial;
      break;
  }
  throw new TypeError('Connection material has an unexpected shape');
}
