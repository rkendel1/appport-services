/**
 * Prodigi's Print API v4.0 over HTTP, through the host's connection: JSON bodies, a per-request timeout, and Prodigi's
 * answers mapped to `ProviderError` (RFC 0001 §9).
 *
 * The API key never reaches this code: every request goes through `context.connection.fetch`, which the host performs
 * with `X-API-Key` attached.
 */
import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from "@appport/core";

export const PRODIGI_API_BASES = Object.freeze({
  sandbox: "https://api.sandbox.prodigi.com",
  live: "https://api.prodigi.com"
});
export const DEFAULT_TIMEOUT_MS = 20_000;
/** Creating an order downloads nothing yet but has been seen to take 4 s in the sandbox; allow more. */
export const CREATE_TIMEOUT_MS = 30_000;

export interface ProdigiRuntime {
  readonly environment: "sandbox" | "live";
  readonly apiBase: string;
  readonly timeoutMs: number;
}

export type ProdigiObject = Record<string, any>;

export interface ProdigiRequest {
  readonly method: "GET" | "POST";
  /** After `/v4.0`, e.g. `/orders`. */
  readonly path: string;
  readonly body?: unknown;
  /** Whether a failure after sending may have left an effect (consequential), or not (observation). */
  readonly consequential: boolean;
  readonly timeoutMs?: number;
}

export interface ProdigiCallContext {
  readonly connection?: ProviderConnection;
  readonly signal?: AbortSignal;
  readonly runtime: ProdigiRuntime;
}

/** What Prodigi answered: the status and the parsed body (Prodigi answers JSON with an `outcome` on every route). */
export interface ProdigiAnswer {
  readonly status: number;
  readonly body: ProdigiObject;
}

/** Prodigi's validation failures as `field: code, code; field: code`. */
export function describeFailures(body: ProdigiObject): string {
  const failures = body?.failures;
  if (!failures || typeof failures !== "object") return "validation failed";
  return Object.entries(failures as Record<string, Array<{ code?: string }>>)
    .map(([field, list]) => `${field}: ${(Array.isArray(list) ? list : []).map((x) => x?.code ?? "?").join(", ")}`)
    .join("; ");
}

/**
 * Maps an answer Prodigi gave with an error status to a `ProviderError`:
 *
 *   400 / ValidationFailed   `failed`, not retryable, code INVALID_REQUEST, Prodigi's failures in details
 *   401                      UNAUTHORIZED (the key is missing or wrong for this environment)
 *   403                      FORBIDDEN
 *   404                      NOT_FOUND
 *   429                      RATE_LIMITED, `failed`, retryable
 *   5xx                      retryable; `unknown` for a consequential call (Prodigi may have acted)
 */
export function prodigiErrorFromAnswer(status: number, body: ProdigiObject, options: { consequential: boolean; what: string }): ProviderError {
  const outcome = typeof body?.outcome === "string" ? body.outcome : undefined;
  const base = { status, ...(outcome ? { providerCode: outcome } : {}) };
  if (status === 400 || outcome?.toLowerCase() === "validationfailed")
    return new ProviderError(`Prodigi refused ${options.what}: ${describeFailures(body)}`, { ...base, code: "INVALID_REQUEST", retryable: false, outcome: "failed", details: { failures: body?.failures ?? {} } });
  if (status === 401) return new ProviderError(`Prodigi refused the API key for ${options.what}`, { ...base, code: "UNAUTHORIZED", retryable: false, outcome: "failed" });
  if (status === 403) return new ProviderError(`Prodigi forbade ${options.what}`, { ...base, code: "FORBIDDEN", retryable: false, outcome: "failed" });
  if (status === 404) return new ProviderError(`Prodigi found nothing for ${options.what}`, { ...base, code: "NOT_FOUND", retryable: false, outcome: "failed" });
  if (status === 429) return new ProviderError(`Prodigi rate-limited ${options.what}`, { ...base, code: "RATE_LIMITED", retryable: true, outcome: "failed" });
  if (status >= 500) return new ProviderError(`Prodigi answered HTTP ${status} to ${options.what}`, { ...base, code: "INTERNAL_ERROR", retryable: true, outcome: options.consequential ? "unknown" : "failed" });
  return new ProviderError(`Prodigi answered HTTP ${status} to ${options.what}`, { ...base, code: "INVALID_REQUEST", retryable: false, outcome: options.consequential ? "unknown" : "failed" });
}

/** A request that never got an answer (unreachable, reset, timed out): `unknown` once a consequential call began. */
export function prodigiNetworkError(error: unknown, options: { consequential: boolean; timedOut: boolean; what: string }): ProviderError {
  const reason = error instanceof Error ? error.message : String(error);
  return new ProviderError(options.timedOut ? `Prodigi did not answer ${options.what} in time: ${reason}` : `Prodigi unreachable for ${options.what}: ${reason}`, {
    code: options.timedOut ? "TIMEOUT" : "INTERNAL_ERROR",
    retryable: true,
    outcome: options.consequential ? "unknown" : "failed",
    cause: error
  });
}

/**
 * Sends one request and answers status and body. Answers for every status the caller lists in `accept` (default 200,
 * 201); any other status is thrown as a `ProviderError`. A body that is not a JSON object after a consequential
 * request is an unknown outcome.
 */
export async function prodigiRequest(call: ProdigiCallContext, request: ProdigiRequest, what: string, accept: readonly number[] = [200, 201]): Promise<ProdigiAnswer> {
  const connection = call.connection;
  if (!connection) throw new ProviderError("The host gave this Prodigi call no connection.", { code: "INTERNAL_ERROR", retryable: false, outcome: "failed" });
  const url = `${call.runtime.apiBase}/v4.0${request.path}`;
  const headers: Record<string, string> = { accept: "application/json" };
  const hasBody = request.method === "POST";
  if (hasBody) headers["content-type"] = "application/json";
  const timeout = AbortSignal.timeout(request.timeoutMs ?? call.runtime.timeoutMs);
  const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
  let response: ProviderHttpResponse;
  let text: string;
  try {
    response = await connection.fetch({ url, method: request.method, headers, ...(hasBody ? { body: request.body === undefined ? "" : JSON.stringify(request.body) } : {}), signal });
    text = await response.text();
  } catch (error) {
    throw prodigiNetworkError(error, { consequential: request.consequential, timedOut: timeout.aborted, what });
  }
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = undefined;
  }
  const object = body && typeof body === "object" && !Array.isArray(body) ? (body as ProdigiObject) : undefined;
  if (!accept.includes(response.status)) throw prodigiErrorFromAnswer(response.status, object ?? {}, { consequential: request.consequential, what });
  if (!object) throw new ProviderError(`Prodigi answered ${response.status} to ${what} with a body that is not a JSON object`, { code: "INTERNAL_ERROR", status: response.status, retryable: false, outcome: request.consequential ? "unknown" : "failed" });
  return { status: response.status, body: object };
}
