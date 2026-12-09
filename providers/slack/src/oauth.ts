/**
 * Slack OAuth 2.0 (v2), as the host runs it.
 *
 * Slack's flow is OAuth 2.0 authorization code with three differences the host's standard (RFC 6749) handling cannot
 * absorb, so this module supplies an `OAuthProtocolProfile` (structurally: this package does not depend on the host):
 *
 *   1. Scopes. Bot scopes go in `scope`, user scopes in `user_scope`, comma-separated. A workspace installation
 *      (connection owner `application`) asks for bot scopes only; a person authorization (owner `person`) asks for user
 *      scopes only. The two are separate connections, never one grant with both.
 *   2. The token response (`oauth.v2.access`) answers HTTP 200 with `{ ok: false, error }` for failures, uses
 *      `token_type: "bot"` / `"user"` rather than `Bearer`, and puts a user token under `authed_user`. It also says which
 *      workspace (`team.id`), app (`app_id`), bot user (`bot_user_id`) and installing person (`authed_user.id`) the grant
 *      belongs to: that becomes the connection's account, the only identity inbound events are routed by.
 *   3. Revocation is the Web API method `auth.revoke`, called with the token itself (no RFC 7009 endpoint).
 *
 * Token rotation (when enabled for the Slack app) is ordinary refresh: `expires_in` (12 hours) and a `refresh_token`,
 * renewed with `grant_type=refresh_token` at the same endpoint; the host refreshes before expiry.
 *
 * PKCE: the host always sends `code_challenge`; Slack's documented v2 flow does not use it. Whether Slack verifies it is
 * not established here (no live verification): the flow's protection relies on the single-use state and the client
 * secret, as Slack documents.
 */
import type { OAuth2Strategy } from "@appport/core";

import { DEFAULT_API_BASE } from "./http.js";
import { SCOPES } from "./operations.js";

/** Scopes Slack grants only to a bot (workspace installation) or only to a person (user token). */
export const BOT_ONLY_SCOPES: readonly string[] = Object.freeze([SCOPES.channelsJoin]);
export const USER_ONLY_SCOPES: readonly string[] = Object.freeze([SCOPES.searchRead, SCOPES.channelsWrite]);

/** The scopes a connection of this kind can be granted, of `scopes` (the rest are never sent to Slack). */
export function scopesFor(scopes: readonly string[], ownerKind: "application" | "person"): string[] {
  const excluded = ownerKind === "application" ? USER_ONLY_SCOPES : BOT_ONLY_SCOPES;
  return scopes.filter((scope) => !excluded.includes(scope));
}

/** Structural copies of the host's OAuth profile types (`@appport/services` `OAuthProtocolProfile`). */
export interface SlackOAuthHttpRequest { readonly url: string; readonly method: "POST"; readonly headers: Readonly<Record<string, string>>; readonly body: string }
export interface SlackOAuthHttpResponse { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array | string }
export interface SlackConnectionAccount { readonly id: string; readonly name?: string; readonly attributes?: Readonly<Record<string, string>> }
export type SlackTokenEndpointResult =
  | { readonly ok: true; readonly tokens: { readonly accessToken: string; readonly refreshToken?: string; readonly expiresAt?: string; readonly scopes?: readonly string[] }; readonly account?: SlackConnectionAccount }
  | { readonly ok: false; readonly kind: "rejected" | "client" | "temporary" | "malformed"; readonly error: string; readonly retryAfterMs?: number };
type OwnerKind = "application" | "person";

export interface SlackOAuthProfile {
  scopeParameters(scopes: readonly string[], context: { readonly ownerKind: OwnerKind }): Readonly<Record<string, string>>;
  parseTokenResponse(response: SlackOAuthHttpResponse, context: { readonly ownerKind: OwnerKind; readonly grant: "authorization_code" | "refresh_token" }, now: Date): SlackTokenEndpointResult;
  readonly revocation: { request(tokens: { readonly accessToken: string }): SlackOAuthHttpRequest; succeeded(response: SlackOAuthHttpResponse): boolean };
  readonly sharedGrants: true;
}

export interface SlackOAuthOptions {
  /** Slack's origin. Default https://slack.com (a simulator's origin in tests). */
  readonly origin?: string;
}

export function slackOAuthStrategy(options: SlackOAuthOptions = {}): OAuth2Strategy {
  const origin = (options.origin ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  return Object.freeze({
    kind: "oauth2",
    label: "Slack",
    authorizeUrl: `${origin}/oauth/v2/authorize`,
    tokenUrl: `${origin}/api/oauth.v2.access`,
    // Every scope a capability of this package can use. A host should request the few a connection needs (connect with
    // explicit `scopes`); requesting all of them is what Slack calls over-scoping.
    scopes: Object.values(SCOPES),
    pkce: true,
    clientAuthentication: "client_secret_post"
  } as const);
}

// Every other Slack error (invalid_code, code_already_used, invalid_refresh_token, token_revoked, ...) is `rejected`.
const CLIENT = new Set(["invalid_client_id", "bad_client_secret", "invalid_client", "bad_redirect_uri", "oauth_authorization_url_mismatch", "invalid_grant_type", "invalid_arguments", "unknown_method"]);
const TEMPORARY = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

const text = (body: Uint8Array | string) => (typeof body === "string" ? body : new TextDecoder().decode(body));
const id = (value: unknown): string | undefined => (typeof value === "string" && /^[A-Z0-9]{2,32}$/.test(value) ? value : undefined);
const name = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined);

function scopesOf(value: unknown): string[] | undefined {
  return typeof value === "string" ? [...new Set(value.split(/[\s,]+/).filter(Boolean))] : undefined;
}

function retryAfterMs(headers: Readonly<Record<string, string>>): { retryAfterMs?: number } {
  const seconds = Number(headers["retry-after"]);
  return Number.isFinite(seconds) && seconds >= 0 && headers["retry-after"] !== undefined ? { retryAfterMs: Math.round(seconds * 1000) } : {};
}

/**
 * Reads an `oauth.v2.access` answer. Never echoes the body. For a workspace installation the token is the bot token
 * (`token_type: "bot"`); for a person it is `authed_user`'s user token. A refresh answer is read the same way, falling
 * back to the top-level token when `authed_user` carries none (Slack's refresh answer shape for user tokens is not
 * verified live).
 */
export function parseSlackTokenResponse(response: SlackOAuthHttpResponse, context: { readonly ownerKind: OwnerKind; readonly grant: "authorization_code" | "refresh_token" }, now: Date): SlackTokenEndpointResult {
  if (response.status === 429 || response.status >= 500) return { ok: false, kind: "temporary", error: response.status === 429 ? "rate_limited" : "server_error", ...retryAfterMs(response.headers) };
  let json: Record<string, any> | undefined;
  try {
    const parsed = JSON.parse(text(response.body)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, any>;
  } catch {
    json = undefined;
  }
  if (response.status !== 200 || !json) return { ok: false, kind: "malformed", error: response.status !== 200 ? `http_${response.status}` : "not_json" };
  if (json.ok !== true) {
    const error = typeof json.error === "string" && /^[a-z0-9_]{1,64}$/.test(json.error) ? json.error : "unknown_error";
    if (TEMPORARY.has(error)) return { ok: false, kind: "temporary", error, ...retryAfterMs(response.headers) };
    return { ok: false, kind: CLIENT.has(error) ? "client" : "rejected", error };
  }

  const user = json.authed_user && typeof json.authed_user === "object" ? json.authed_user as Record<string, any> : {};
  let grant: Record<string, any>;
  let tokenKind: "bot" | "user";
  if (context.ownerKind === "application") {
    grant = json;
    tokenKind = "bot";
    if (json.token_type !== "bot") return { ok: false, kind: "malformed", error: "not_a_bot_token" };
  } else {
    tokenKind = "user";
    grant = typeof user.access_token === "string" ? user : json;
    if (grant.token_type !== "user") return { ok: false, kind: "malformed", error: "not_a_user_token" };
  }
  if (typeof grant.access_token !== "string" || !grant.access_token) return { ok: false, kind: "malformed", error: "missing_access_token" };
  const expiresIn = typeof grant.expires_in === "number" ? grant.expires_in : undefined;
  const scopes = scopesOf(grant.scope);
  const tokens = {
    accessToken: grant.access_token as string,
    ...(typeof grant.refresh_token === "string" && grant.refresh_token ? { refreshToken: grant.refresh_token as string } : {}),
    ...(expiresIn !== undefined && Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() } : {}),
    ...(scopes ? { scopes } : {})
  };

  const teamId = id(json.team?.id) ?? id(json.team_id);
  if (!teamId) {
    // An Enterprise Grid org-wide installation names no workspace: not supported (see the README).
    if (context.grant === "authorization_code") return { ok: false, kind: "malformed", error: json.is_enterprise_install === true ? "enterprise_install_unsupported" : "missing_team" };
    return { ok: true, tokens };
  }
  const attributes: Record<string, string> = { tokenType: tokenKind };
  const appId = id(json.app_id);
  if (appId) attributes.appId = appId;
  const enterpriseId = id(json.enterprise?.id);
  if (enterpriseId) attributes.enterpriseId = enterpriseId;
  if (tokenKind === "bot") {
    const botUserId = id(json.bot_user_id);
    if (botUserId) attributes.botUserId = botUserId;
    const installer = id(user.id);
    if (installer) attributes.installerUserId = installer;
  } else {
    const userId = id(user.id) ?? id(json.user_id);
    if (userId) attributes.userId = userId;
  }
  const teamName = name(json.team?.name);
  return { ok: true, tokens, account: { id: teamId, ...(teamName ? { name: teamName } : {}), attributes } };
}

/** The OAuth profile a host registers with Slack (`oauthProfile`). */
export function slackOAuthProfile(options: SlackOAuthOptions = {}): SlackOAuthProfile {
  const origin = (options.origin ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  return Object.freeze({
    scopeParameters(scopes: readonly string[], context: { readonly ownerKind: OwnerKind }): Readonly<Record<string, string>> {
      // `scope` is always set (empty for a person) so the host never adds a space-separated one. A scope Slack cannot
      // grant to this kind of token is not sent (it would make Slack refuse the whole request).
      const usable = scopesFor(scopes, context.ownerKind).join(",");
      return context.ownerKind === "application" ? { scope: usable } : { scope: "", user_scope: usable };
    },
    parseTokenResponse: parseSlackTokenResponse,
    revocation: Object.freeze({
      request(tokens: { readonly accessToken: string }): SlackOAuthHttpRequest {
        return { url: `${origin}/api/auth.revoke`, method: "POST", headers: { Authorization: `Bearer ${tokens.accessToken}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: "" };
      },
      succeeded(response: SlackOAuthHttpResponse): boolean {
        if (response.status !== 200) return false;
        try {
          const body = JSON.parse(text(response.body)) as { ok?: unknown; revoked?: unknown; error?: unknown };
          // A token Slack already considers revoked or unknown is revoked as far as this grant is concerned.
          return (body.ok === true && body.revoked === true) || body.error === "token_revoked" || body.error === "invalid_auth";
        } catch {
          return false;
        }
      }
    }),
    sharedGrants: true as const
  });
}
