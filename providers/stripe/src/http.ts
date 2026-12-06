/**
 * Stripe over its HTTP API, through the host's connection: form-encoded bodies, `Stripe-Version`, `Idempotency-Key`,
 * a per-request timeout, and Stripe's error format mapped to `ProviderError` (RFC 0001 §9).
 *
 * The credential never reaches this code: every request goes through `context.connection.fetch`, which the host
 * performs with the key attached.
 */
import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from "@appport/core";
import { redactCredentials } from "./credentials.js";

/** Stripe's API version SaaSKit pins; the default for `configuration.stripeVersion`. */
export const DEFAULT_STRIPE_VERSION = "2024-06-20";
export const DEFAULT_API_BASE = "https://api.stripe.com";
export const DEFAULT_TIMEOUT_MS = 15_000;

/** The provider's runtime: its resolved, non-secret configuration. */
export interface StripeRuntime {
  readonly apiBase: string;
  readonly stripeVersion: string;
  readonly timeoutMs: number;
}

export type StripeObject = Record<string, any>;

/**
 * Stripe's form encoding: nested objects as `a[b][c]=v`, arrays as `a[0][b]=v` (or `a[0]=v` for scalars); `undefined`
 * and `null` are left out. Byte-for-byte the encoder SaaSKit uses (`components/stripe/stripe.ts` 9-19), so a request
 * built from the same object in the same key order is the same request on the wire.
 */
export function formEncode(value: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (item && typeof item === "object" ? out.push(...formEncode(item as Record<string, unknown>, `${key}[${i}]`)) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`)));
    else if (typeof v === "object") out.push(...formEncode(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

/** Parses `Retry-After` (seconds, or an HTTP date) into milliseconds from `now`. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const SNAKE = /[^A-Za-z0-9]+/g;
function stripeCode(code: string): string {
  const upper = code.replace(SNAKE, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return `stripe.${/^[A-Z]/.test(upper) ? upper : `E_${upper || "ERROR"}`}`;
}

/**
 * Maps a Stripe error answer to a `ProviderError`:
 *
 *   402            a decline: `failed` (known not to have happened), not retryable; code `stripe.<CODE>`, e.g.
 *                  `stripe.CARD_DECLINED`; the declined payment intent's id in `details.paymentIntent`
 *   429            rate limited: `failed` (Stripe did not run it), retryable, `retryAfterMs` from `Retry-After`
 *   409            a concurrent request with the same idempotency key: retryable; `unknown` for a consequential call
 *                  (the other request may complete it), `failed` for an observation
 *   5xx            retryable; `unknown` for a consequential call (Stripe may have acted), `failed` for an observation
 *   400 idempotency_error  the key was used with other parameters: `failed`, not retryable, `stripe.IDEMPOTENCY_ERROR`
 *   other 4xx      `failed`, not retryable (400 INVALID_REQUEST, 401 UNAUTHORIZED, 403 FORBIDDEN, 404 NOT_FOUND)
 *
 * `Stripe-Should-Retry: true|false`, when present, overrides `retryable`.
 */
export function stripeErrorFromResponse(status: number, body: unknown, headers: { get(name: string): string | null }, options: { consequential: boolean; now?: number }): ProviderError {
  const error: StripeObject = (body && typeof body === "object" && (body as StripeObject).error && typeof (body as StripeObject).error === "object" ? (body as StripeObject).error : {}) as StripeObject;
  const type = typeof error.type === "string" ? error.type : undefined;
  const providerCodeRaw = typeof error.code === "string" ? error.code : undefined;
  const declineCode = typeof error.decline_code === "string" ? error.decline_code : undefined;
  const shouldRetry = headers.get("stripe-should-retry");
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"), options.now);
  let code: string;
  let retryable = false;
  let outcome: "failed" | "unknown" = "failed";
  if (status === 402) {
    code = stripeCode(providerCodeRaw ?? type ?? "card_error");
  } else if (status === 429) {
    code = "RATE_LIMITED";
    retryable = true;
  } else if (status === 409) {
    code = "CONFLICT";
    retryable = true;
    outcome = options.consequential ? "unknown" : "failed";
  } else if (status >= 500) {
    code = "INTERNAL_ERROR";
    retryable = true;
    outcome = options.consequential ? "unknown" : "failed";
  } else if (type === "idempotency_error") {
    code = "stripe.IDEMPOTENCY_ERROR";
  } else if (status === 401) code = "UNAUTHORIZED";
  else if (status === 403) code = "FORBIDDEN";
  else if (status === 404) code = "NOT_FOUND";
  else code = "INVALID_REQUEST";
  if (shouldRetry === "true") retryable = true;
  else if (shouldRetry === "false") retryable = false;
  const message = redactCredentials(typeof error.message === "string" && error.message ? error.message : `Stripe answered ${status}`);
  const requestId = headers.get("request-id");
  const paymentIntent = error.payment_intent && typeof error.payment_intent === "object" && typeof error.payment_intent.id === "string" ? error.payment_intent.id : undefined;
  const details: Record<string, string> = {};
  if (type) details.type = type;
  if (declineCode) details.declineCode = declineCode;
  if (typeof error.param === "string") details.param = redactCredentials(error.param);
  if (requestId) details.requestId = requestId;
  if (paymentIntent) details.paymentIntent = paymentIntent;
  return new ProviderError(message, {
    code: code as never,
    status,
    ...(providerCodeRaw ?? declineCode ?? type ? { providerCode: (providerCodeRaw ?? declineCode ?? type)! } : {}),
    retryable,
    outcome,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    details
  });
}

/** A request that never got an answer (unreachable, reset, timed out): `unknown` once a consequential call began. */
export function stripeNetworkError(error: unknown, options: { consequential: boolean; timedOut: boolean }): ProviderError {
  const reason = redactCredentials(error instanceof Error ? error.message : String(error));
  return new ProviderError(options.timedOut ? `Stripe did not answer in time: ${reason}` : `Stripe unreachable: ${reason}`, {
    code: options.timedOut ? "TIMEOUT" : "INTERNAL_ERROR",
    // With an idempotency key the same request is safe to send again: Stripe answers the first result.
    retryable: true,
    outcome: options.consequential ? "unknown" : "failed",
    cause: error
  });
}

export interface StripeRequest {
  readonly method: "GET" | "POST" | "DELETE";
  /** e.g. `/v1/customers`. */
  readonly path: string;
  /** Form-encoded as the body (POST, DELETE) or as the query string (GET). Key order is kept. */
  readonly params?: Record<string, unknown>;
  readonly idempotencyKey?: string;
  /** Whether a failure after sending may have left an effect (consequential), or not (observation). */
  readonly consequential: boolean;
}

/** What a handler gives `stripeRequest`: the call's connection, signal and the provider runtime. */
export interface StripeCallContext {
  readonly connection?: ProviderConnection;
  readonly signal?: AbortSignal;
  readonly runtime: StripeRuntime;
}

/** Sends one request to Stripe through the connection; answers the parsed object or throws a `ProviderError`. */
export async function stripeRequest(call: StripeCallContext, request: StripeRequest): Promise<StripeObject> {
  const connection = call.connection;
  if (!connection) throw new ProviderError("The host gave this Stripe call no connection.", { code: "INTERNAL_ERROR", retryable: false, outcome: "failed" });
  const { runtime } = call;
  const encoded = request.params ? formEncode(request.params).join("&") : "";
  const hasBody = request.method !== "GET" && encoded.length > 0;
  const url = `${runtime.apiBase.replace(/\/+$/, "")}${request.path}${request.method === "GET" && encoded ? `?${encoded}` : ""}`;
  const headers: Record<string, string> = { "stripe-version": runtime.stripeVersion };
  if (hasBody) headers["content-type"] = "application/x-www-form-urlencoded";
  if (request.idempotencyKey) headers["idempotency-key"] = request.idempotencyKey;
  const timeout = AbortSignal.timeout(runtime.timeoutMs);
  const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
  let response: ProviderHttpResponse;
  let text: string;
  try {
    response = await connection.fetch({ url, method: request.method, headers, ...(hasBody ? { body: encoded } : {}), signal });
    text = await response.text();
  } catch (error) {
    throw stripeNetworkError(error, { consequential: request.consequential, timedOut: timeout.aborted });
  }
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    if (response.ok) {
      throw new ProviderError(`Stripe answered ${response.status} with a body that is not JSON`, { code: "INTERNAL_ERROR", status: response.status, retryable: false, outcome: request.consequential ? "unknown" : "failed" });
    }
    parsed = {};
  }
  if (!response.ok) throw stripeErrorFromResponse(response.status, parsed, response.headers, { consequential: request.consequential });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderError(`Stripe answered ${response.status} with a body that is not an object`, { code: "INTERNAL_ERROR", status: response.status, retryable: false, outcome: request.consequential ? "unknown" : "failed" });
  }
  return parsed as StripeObject;
}

/** Stripe's search query string literal: single-quoted, with `\` and `'` escaped. */
export function searchLiteral(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** A Stripe search clause on a metadata key: `metadata['key']:'value'`. */
export function metadataClause(key: string, value: string): string {
  return `metadata[${searchLiteral(key)}]:${searchLiteral(value)}`;
}
