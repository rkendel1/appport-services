/**
 * The Slack Web API over the host's connection. Every method is called as `POST <apiBase>/api/<method>` with an
 * `application/x-www-form-urlencoded` body (accepted by every Web API method; structured arguments such as `blocks`
 * and `metadata` are JSON strings, as Slack documents). The token never reaches this code: the host performs
 * `context.connection.fetch` with `Authorization: Bearer` attached and renews a rotating token before it expires.
 *
 * Slack answers most failures with HTTP 200 and `{ ok: false, error }`; rate limiting is HTTP 429 with Retry-After.
 * Both are mapped to `ProviderError` here. A rejected token (`invalid_auth`, `token_revoked`, ...) is reported as
 * UNAUTHORIZED with `details.reason: "credential_rejected"`, which tells the host to require reauthorization (Slack
 * never answers HTTP 401).
 */
import { createHash } from "node:crypto";

import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from "@appport/core";

export const DEFAULT_API_BASE = "https://slack.com";
export const DEFAULT_TIMEOUT_MS = 15_000;

export interface SlackRuntime {
  readonly apiBase: string;
  readonly timeoutMs: number;
}

export type SlackObject = Record<string, any>;
export type SlackArguments = Readonly<Record<string, string | number | boolean | object | undefined>>;

const CREDENTIAL_REJECTED = new Set(["not_authed", "invalid_auth", "account_inactive", "token_revoked", "no_such_token", "org_login_required"]);
const FORBIDDEN = new Set([
  "not_in_channel", "is_archived", "channel_is_archived", "restricted_action", "no_permission", "access_denied", "cant_update_message",
  "cant_delete_message", "edit_window_closed", "method_not_supported_for_channel_type", "ekm_access_denied", "team_access_not_granted",
  "user_is_restricted", "not_allowed_token_type", "missing_scope", "is_private"
]);
const NOT_FOUND = new Set(["channel_not_found", "user_not_found", "users_not_found", "message_not_found", "thread_not_found", "team_not_found", "bot_not_found"]);
const SERVER = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

/** A Slack error code when it is a plain identifier. Messages are never surfaced. */
function slackCode(body: SlackObject | undefined): string | undefined {
  const code = body?.error;
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) ? code : undefined;
}

/**
 * Maps a Slack failure to a `ProviderError`:
 *
 *   HTTP 429 / `ratelimited`                    RATE_LIMITED, retryable, Retry-After
 *   HTTP 5xx / internal_error, fatal_error ...  INTERNAL_ERROR, retryable; `unknown` outcome for consequential calls
 *   invalid_auth, token_revoked, ...            UNAUTHORIZED, details.reason credential_rejected (host: reauthorize)
 *   token_expired                               UNAUTHORIZED, details.reason credential_expired
 *   missing_scope, not_allowed_token_type, ...  FORBIDDEN (details.needed: the scope Slack names)
 *   channel_not_found, message_not_found, ...   NOT_FOUND
 *   anything else                               INVALID_REQUEST (Slack processed and refused it: failed)
 */
export function slackError(status: number, body: SlackObject | undefined, headers: { get(name: string): string | null }, consequential: boolean): ProviderError {
  const providerCode = slackCode(body);
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"));
  const common = { status, ...(providerCode ? { providerCode } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 429 || providerCode === "ratelimited") return new ProviderError("Slack rate-limited the request", { code: "RATE_LIMITED", retryable: true, outcome: "failed", ...common });
  if (status >= 500 || (providerCode && SERVER.has(providerCode))) {
    return new ProviderError(`Slack failed to answer (${providerCode ?? status})`, { code: "INTERNAL_ERROR", retryable: true, outcome: consequential ? "unknown" : "failed", ...common });
  }
  if (status !== 200) return new ProviderError(`Slack answered HTTP ${status}`, { code: "INVALID_REQUEST", retryable: false, outcome: "failed", ...common });
  if (providerCode && CREDENTIAL_REJECTED.has(providerCode)) {
    return new ProviderError(`Slack rejected the connection's token (${providerCode})`, { code: "UNAUTHORIZED", retryable: false, outcome: "failed", ...common, details: { reason: "credential_rejected" } });
  }
  if (providerCode === "token_expired") return new ProviderError("Slack says the token expired", { code: "UNAUTHORIZED", retryable: false, outcome: "failed", ...common, details: { reason: "credential_expired" } });
  if (providerCode && FORBIDDEN.has(providerCode)) {
    const needed = typeof body?.needed === "string" && /^[a-z:.,_]{1,200}$/.test(body.needed) ? body.needed : undefined;
    return new ProviderError(`Slack refused the request (${providerCode})`, { code: "FORBIDDEN", retryable: false, outcome: "failed", ...common, details: { reason: providerCode, ...(needed ? { needed } : {}) } });
  }
  if (providerCode && NOT_FOUND.has(providerCode)) return new ProviderError(`Slack could not find it (${providerCode})`, { code: "NOT_FOUND", retryable: false, outcome: "failed", ...common });
  return new ProviderError(`Slack refused the request (${providerCode ?? "unknown_error"})`, { code: "INVALID_REQUEST", retryable: false, outcome: "failed", ...common });
}

/** The form body for a Web API call: undefined arguments are omitted, objects and arrays are JSON. */
export function formBody(args: SlackArguments): string {
  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined) continue;
    form.set(name, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  return form.toString();
}

export interface SlackAnswer {
  readonly body: SlackObject;
  readonly headers: { get(name: string): string | null };
}

/**
 * Calls a Web API method. `accept` lists Slack error codes the caller handles itself (answered, not thrown), e.g.
 * `message_not_found` for an idempotent delete.
 */
export async function slackCall(connection: ProviderConnection, runtime: SlackRuntime, method: string, args: SlackArguments, options: { consequential: boolean; accept?: readonly string[] }): Promise<SlackAnswer> {
  if (!/^[a-z]+(\.[a-zA-Z]+)+$/.test(method)) throw new ProviderError("Not a Slack Web API method name", { code: "INVALID_REQUEST", retryable: false, outcome: "failed" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.timeoutMs);
  let response: ProviderHttpResponse;
  try {
    response = await connection.fetch({
      url: `${runtime.apiBase}/api/${method}`,
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: formBody(args),
      signal: controller.signal
    });
  } catch (error) {
    if (error instanceof ProviderError || (error as { name?: string })?.name === "ProviderError") throw error;
    const timedOut = controller.signal.aborted;
    throw new ProviderError(timedOut ? "Slack did not answer in time" : "Slack could not be reached", {
      code: timedOut ? "TIMEOUT" : "INTERNAL_ERROR", retryable: true, outcome: options.consequential ? "unknown" : "failed", cause: error
    });
  } finally {
    clearTimeout(timer);
  }
  let body: SlackObject | undefined;
  const text = await response.text();
  try {
    body = text ? (JSON.parse(text) as SlackObject) : undefined;
  } catch {
    body = undefined;
  }
  if (response.status === 200 && body?.ok === true) return { body, headers: response.headers };
  if (response.status === 200 && body && options.accept?.includes(slackCode(body) ?? "")) return { body, headers: response.headers };
  if (response.status === 200 && !body) {
    throw new ProviderError("Slack answered something that is not JSON", { code: "INTERNAL_ERROR", retryable: true, outcome: options.consequential ? "unknown" : "failed", status: 200 });
  }
  throw slackError(response.status, body, response.headers, options.consequential);
}

/** The next page cursor Slack returned (empty string = no more pages). */
export function nextCursor(body: SlackObject): string | null {
  const cursor = body?.response_metadata?.next_cursor;
  return typeof cursor === "string" && cursor ? cursor : null;
}

/**
 * The reference a sent message carries in its metadata (`appport_message.reference`): sha256 of the call's
 * idempotency key, so a caller that lost an answer can look the message up (conversations.history with metadata)
 * instead of sending it twice. Slack itself has no idempotency key for chat.postMessage.
 */
export function messageReference(idempotencyKey: string): string {
  return createHash("sha256").update(`slack.message\u0000${idempotencyKey}`).digest("base64url").slice(0, 32);
}
