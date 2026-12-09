/**
 * Google Calendar API v3 over the host's connection: JSON bodies, a per-request timeout, and Google's error format
 * mapped to `ProviderError` (RFC 0001 §9). The OAuth access token never reaches this code: every request goes through
 * `context.connection.fetch`, which the host performs with `Authorization: Bearer` attached (and renews when due).
 */
import { createHash } from "node:crypto";

import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from "@appport/core";

export const DEFAULT_API_BASE = "https://www.googleapis.com";
export const DEFAULT_TIMEOUT_MS = 15_000;

/** The provider's runtime: its resolved, non-secret configuration. */
export interface GoogleCalendarRuntime {
  readonly apiBase: string;
  readonly timeoutMs: number;
}

export type GoogleObject = Record<string, any>;

export interface GoogleRequest {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Path under `/calendar/v3`, already encoded, e.g. `/calendars/primary/events`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Whether a failure after the request was sent may have taken effect (consequential operations). */
  readonly consequential: boolean;
}

/** Parses `Retry-After` (seconds, or an HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Google's `error.errors[0].reason`, when it is a plain identifier. Messages are never surfaced. */
function googleReason(body: GoogleObject | undefined): string | undefined {
  const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status;
  return typeof reason === "string" && /^[A-Za-z_]{1,64}$/.test(reason) ? reason : undefined;
}

const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "RESOURCE_EXHAUSTED"]);

/**
 * Maps a Google error answer to a `ProviderError`:
 *
 *   400                   INVALID_REQUEST, failed
 *   401                   UNAUTHORIZED, failed (the host has already renewed once and resent)
 *   403 rate/quota        RATE_LIMITED, failed, retryable (Google's usage limits answer 403 as well as 429)
 *   403 other             FORBIDDEN, failed (insufficient scope, no access to the calendar)
 *   404                   NOT_FOUND, failed
 *   409                   CONFLICT, failed (an id that already exists)
 *   410                   googlecalendar.GONE, failed (deleted resource, or an expired sync token)
 *   412                   CONFLICT, failed (the event changed since `ifMatch`)
 *   429                   RATE_LIMITED, failed, retryable
 *   5xx                   INTERNAL_ERROR: `unknown` for consequential operations, retryable
 */
export function googleError(status: number, body: GoogleObject | undefined, headers: { get(name: string): string | null }, consequential: boolean): ProviderError {
  const reason = googleReason(body);
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"));
  const common = { status, ...(reason ? { providerCode: reason } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 429 || (status === 403 && reason && RATE_REASONS.has(reason))) {
    return new ProviderError("Google Calendar rate limit", { code: "RATE_LIMITED", retryable: true, outcome: "failed", ...common });
  }
  if (status >= 500) {
    return new ProviderError(`Google Calendar answered ${status}`, { code: "INTERNAL_ERROR", retryable: true, outcome: consequential ? "unknown" : "failed", ...common });
  }
  const code = status === 400 ? "INVALID_REQUEST"
    : status === 401 ? "UNAUTHORIZED"
    : status === 403 ? "FORBIDDEN"
    : status === 404 ? "NOT_FOUND"
    : status === 409 || status === 412 ? "CONFLICT"
    : status === 410 ? "googlecalendar.GONE"
    : "INVALID_REQUEST";
  return new ProviderError(`Google Calendar refused the request (${status}${reason ? ` ${reason}` : ""})`, { code, retryable: false, outcome: "failed", ...common });
}

export interface GoogleAnswer {
  readonly status: number;
  readonly body: GoogleObject | undefined;
  readonly headers: { get(name: string): string | null };
}

/**
 * Sends one request. Answers 2xx and the statuses in `accept` (so callers can treat e.g. 404/409/410 as data); maps any
 * other answer with `googleError`. A network failure or timeout is `unknown` for a consequential request (it may have
 * been processed) and `failed` otherwise.
 */
export async function googleRequest(connection: ProviderConnection, runtime: GoogleCalendarRuntime, request: GoogleRequest, accept: readonly number[] = []): Promise<GoogleAnswer> {
  const url = new URL(`${runtime.apiBase.replace(/\/$/, "")}/calendar/v3${request.path}`);
  for (const [name, value] of Object.entries(request.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.timeoutMs);
  let response: ProviderHttpResponse;
  try {
    response = await connection.fetch({
      url: url.toString(),
      method: request.method,
      headers: { accept: "application/json", ...(request.body !== undefined ? { "content-type": "application/json" } : {}), ...(request.headers ?? {}) },
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
      signal: controller.signal
    });
  } catch (error) {
    if (error instanceof ProviderError || (error as { name?: string })?.name === "ProviderError") throw error;
    const timedOut = controller.signal.aborted;
    throw new ProviderError(timedOut ? "Google Calendar did not answer in time" : "Google Calendar could not be reached", {
      code: timedOut ? "TIMEOUT" : "INTERNAL_ERROR", retryable: true, outcome: request.consequential ? "unknown" : "failed", cause: error
    });
  } finally {
    clearTimeout(timer);
  }
  let body: GoogleObject | undefined;
  const text = await response.text();
  if (text) {
    try {
      body = JSON.parse(text) as GoogleObject;
    } catch {
      body = undefined;
    }
  }
  if (response.ok || accept.includes(response.status)) return { status: response.status, body, headers: response.headers };
  throw googleError(response.status, body, response.headers, request.consequential);
}

// ── Deterministic identifiers: Google's own idempotency ──────────────────────────────────────────

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

function base32hex(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32HEX[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The event id for a create, derived from the caller's idempotency key and the calendar. Google accepts a
 * client-chosen id (base32hex characters, 5-1024 long) and refuses a second event with the same id (409), so a retry
 * with the same key can never create a second event, and an unknown outcome is verified by reading this id.
 */
export function eventIdFor(calendarId: string, idempotencyKey: string): string {
  return `ap${base32hex(createHash("sha256").update(`${calendarId}\u0000${idempotencyKey}`).digest())}`;
}

/** The push channel id for a watch, derived from the key (Google: `[A-Za-z0-9\-_+/=]`, at most 64 characters). */
export function channelIdFor(calendarId: string, idempotencyKey: string): string {
  return `ap-${createHash("sha256").update(`watch\u0000${calendarId}\u0000${idempotencyKey}`).digest("base64url")}`;
}

/** A path segment, encoded. */
export const seg = (value: string) => encodeURIComponent(value);
