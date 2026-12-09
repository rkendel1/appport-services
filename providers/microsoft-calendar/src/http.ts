/**
 * Microsoft Graph v1.0 over the host's connection: JSON bodies, a per-request timeout, Graph's error format mapped to
 * `ProviderError`. The access token never reaches this code: every request goes through `context.connection.fetch`,
 * which the host performs with `Authorization: Bearer` attached (and renews when due, or once on a 401).
 *
 * Every request asks Graph for UTC times (`Prefer: outlook.timezone="UTC"`), so event times are unambiguous
 * instants; each event's own time zone is kept from `originalStartTimeZone` / `originalEndTimeZone`.
 */
import { createHash } from "node:crypto";

import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from "@appport/core";

export const DEFAULT_API_BASE = "https://graph.microsoft.com";
export const DEFAULT_TIMEOUT_MS = 15_000;
export const UTC_PREFERENCE = 'outlook.timezone="UTC"';

export interface MicrosoftCalendarRuntime {
  readonly apiBase: string;
  readonly timeoutMs: number;
}

export type GraphObject = Record<string, any>;

export interface GraphRequest {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** A path under `/v1.0` (e.g. `/me/calendars`), or an absolute Graph URL Graph itself returned (`@odata.nextLink`). */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra `Prefer` values (UTC times are always preferred). */
  readonly prefer?: readonly string[];
  /** Whether a failure after the request was sent may have taken effect (consequential operations). */
  readonly consequential: boolean;
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Graph's `error.code` when it is a plain identifier. Messages are never surfaced. */
function graphCode(body: GraphObject | undefined): string | undefined {
  const code = body?.error?.code;
  return typeof code === "string" && /^[A-Za-z_.]{1,64}$/.test(code) ? code : undefined;
}

/**
 * Maps a Graph error answer to a `ProviderError`:
 *
 *   400           INVALID_REQUEST, failed
 *   401           UNAUTHORIZED, failed (the host already renewed once and resent)
 *   403           FORBIDDEN, failed (permission not granted, or no access to the mailbox/calendar)
 *   404           NOT_FOUND, failed
 *   409 / 412     CONFLICT, failed (412: the event changed since `ifMatch`)
 *   410           microsoftcalendar.GONE, failed (an expired delta token: sync again without it)
 *   429           RATE_LIMITED, failed, retryable, with Retry-After (Graph throttling)
 *   503 / 504     RATE_LIMITED when Graph sent Retry-After (throttling), else INTERNAL_ERROR; `unknown` for writes
 *   other 5xx     INTERNAL_ERROR, retryable; `unknown` for consequential operations
 */
export function graphError(status: number, body: GraphObject | undefined, headers: { get(name: string): string | null }, consequential: boolean): ProviderError {
  const providerCode = graphCode(body);
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"));
  const common = { status, ...(providerCode ? { providerCode } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 429) return new ProviderError("Microsoft Graph throttled the request", { code: "RATE_LIMITED", retryable: true, outcome: "failed", ...common });
  if (status >= 500) {
    // A throttled write (503 + Retry-After) was refused before processing per Graph's guidance, but this package does
    // not assume so: a consequential request's outcome stays unknown.
    const throttled = (status === 503 || status === 504) && retryAfterMs !== undefined;
    return new ProviderError(`Microsoft Graph answered ${status}`, { code: throttled ? "RATE_LIMITED" : "INTERNAL_ERROR", retryable: true, outcome: consequential ? "unknown" : "failed", ...common });
  }
  const code = status === 400 ? "INVALID_REQUEST"
    : status === 401 ? "UNAUTHORIZED"
    : status === 403 ? "FORBIDDEN"
    : status === 404 ? "NOT_FOUND"
    : status === 409 || status === 412 ? "CONFLICT"
    : status === 410 ? "microsoftcalendar.GONE"
    : "INVALID_REQUEST";
  return new ProviderError(`Microsoft Graph refused the request (${status}${providerCode ? ` ${providerCode}` : ""})`, { code, retryable: false, outcome: "failed", ...common });
}

export interface GraphAnswer {
  readonly status: number;
  readonly body: GraphObject | undefined;
  readonly headers: { get(name: string): string | null };
}

/**
 * The URL for a request. A path Graph returned (`@odata.nextLink`, `@odata.deltaLink`) must be on the configured
 * API origin: a link elsewhere is refused (the host's egress allow-list refuses it too; this check comes first).
 */
export function graphUrl(runtime: MicrosoftCalendarRuntime, path: string, query: GraphRequest["query"] = {}): URL {
  const base = runtime.apiBase.replace(/\/$/, "");
  let url: URL;
  if (/^https?:\/\//i.test(path)) {
    url = new URL(path);
    if (url.origin !== new URL(base).origin || !url.pathname.startsWith("/v1.0/")) {
      throw new ProviderError("A paging link points outside Microsoft Graph", { code: "INVALID_REQUEST", retryable: false, outcome: "failed" });
    }
  } else {
    url = new URL(`${base}/v1.0${path}`);
  }
  for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value));
  return url;
}

export async function graphRequest(connection: ProviderConnection, runtime: MicrosoftCalendarRuntime, request: GraphRequest, accept: readonly number[] = []): Promise<GraphAnswer> {
  const url = graphUrl(runtime, request.path, request.query);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.timeoutMs);
  let response: ProviderHttpResponse;
  try {
    response = await connection.fetch({
      url: url.toString(),
      method: request.method,
      headers: {
        accept: "application/json",
        prefer: [UTC_PREFERENCE, ...(request.prefer ?? [])].join(", "),
        ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(request.headers ?? {})
      },
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
      signal: controller.signal
    });
  } catch (error) {
    if (error instanceof ProviderError || (error as { name?: string })?.name === "ProviderError") throw error;
    const timedOut = controller.signal.aborted;
    throw new ProviderError(timedOut ? "Microsoft Graph did not answer in time" : "Microsoft Graph could not be reached", {
      code: timedOut ? "TIMEOUT" : "INTERNAL_ERROR", retryable: true, outcome: request.consequential ? "unknown" : "failed", cause: error
    });
  } finally {
    clearTimeout(timer);
  }
  let body: GraphObject | undefined;
  const text = await response.text();
  if (text) {
    try {
      body = JSON.parse(text) as GraphObject;
    } catch {
      body = undefined;
    }
  }
  if (response.ok || accept.includes(response.status)) return { status: response.status, body, headers: response.headers };
  throw graphError(response.status, body, response.headers, request.consequential);
}

/**
 * The `transactionId` for a create, derived from the caller's reference and the calendar. Graph documents
 * `transactionId` as the client's identifier "for the server to avoid redundant POST operations in case of client
 * retries to create the same event".
 */
export function transactionIdFor(calendarId: string, reference: string): string {
  return `ap-${createHash("sha256").update(`${calendarId}\u0000${reference}`).digest("base64url")}`;
}

/** A path segment, encoded. */
export const seg = (value: string) => encodeURIComponent(value);

/** The calendar path: `me/calendar` (default) or `me/calendars/{id}`. */
export function calendarPath(calendarId: string): string {
  return calendarId === "default" ? "/me/calendar" : `/me/calendars/${seg(calendarId)}`;
}
