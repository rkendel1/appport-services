/**
 * Slack inbound requests: the Events API and interactivity, both signed the same way.
 *
 *   X-Slack-Request-Timestamp: <unix seconds>
 *   X-Slack-Signature:         v0=<hex HMAC-SHA256(signing secret, "v0:" + timestamp + ":" + raw body)>
 *
 * `verifySlackRequest` checks the signature (constant-time, against every current signing secret, so the signing
 * secret can be rotated) and the timestamp (five minutes either way, as Slack recommends), before anything in the body
 * is read. It then reads one of:
 *
 *   - Events API, JSON:   `url_verification` (a challenge to echo), `event_callback` (an event), `app_rate_limited`.
 *   - Interactivity, form: `payload=<JSON>` (`block_actions`, `view_submission`, `view_closed`, `shortcut`,
 *     `message_action`, ...).
 *
 * The event id the host deduplicates on is Slack's `event_id` (the same across Slack's retries); for an interaction,
 * its `trigger_id`; for a challenge, a digest of the challenge. The deprecated verification `token` and any
 * `response_url` (a bearer URL that can post to the conversation) are removed before the payload leaves this module:
 * nothing downstream stores them.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { NormalizedProviderEvent, ProviderWebhookEvent, WebhookRefusal, WebhookRefusalReason } from "@appport/core";
import type { JsonValue } from "@appport/protocol";

import { eventData, interactionData, urlVerificationData } from "./schemas.js";

/** Slack's recommended freshness window. */
export const SLACK_TIMESTAMP_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 1_000_000;

function refusal(reason: WebhookRefusalReason, message: string): WebhookRefusal {
  return { refused: true, reason, message };
}

/** `v0=<hex>` for a body (what Slack sends; also what a simulator or test signs with). */
export function slackSignature(secret: string, timestamp: string | number, body: string | Uint8Array): string {
  const mac = createHmac("sha256", secret);
  mac.update(`v0:${timestamp}:`);
  mac.update(typeof body === "string" ? Buffer.from(body, "utf8") : body);
  return `v0=${mac.digest("hex")}`;
}

function verifies(secrets: readonly string[], timestamp: string, raw: Uint8Array, presented: string): boolean {
  const given = Buffer.from(presented, "utf8");
  let match = false;
  for (const secret of secrets) {
    if (typeof secret !== "string" || !secret) continue;
    const expected = Buffer.from(slackSignature(secret, timestamp, raw), "utf8");
    if (given.length === expected.length && timingSafeEqual(given, expected)) match = true;
  }
  return match;
}

/** Removes what must not be kept: the verification token and bearer `response_url`s, anywhere in the payload. */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (key === "token" || key === "response_url" || key === "response_urls") continue;
    out[key] = stripSecrets(inner);
  }
  return out;
}

const digest = (value: string) => createHash("sha256").update(value).digest("base64url").slice(0, 32);
const ID = /^[A-Za-z0-9._-]{1,128}$/;

export interface SlackInboundPayload {
  readonly kind: "url_verification" | "event_callback" | "app_rate_limited" | "interaction";
  /** The body without its verification token or response URLs. */
  readonly body: Record<string, unknown>;
  /** Slack's retry count (`X-Slack-Retry-Num`), when this is a retry. */
  readonly retryNum: number | null;
  readonly retryReason: string | null;
}

/**
 * Verifies one inbound Slack request (the host's `webhooks.verify`). Never throws for a bad request.
 */
export function verifySlackRequest(raw: Uint8Array, headers: Readonly<Record<string, string>>, secrets: readonly string[], now: Date): ProviderWebhookEvent | WebhookRefusal {
  try {
    if (!secrets.some((secret) => typeof secret === "string" && secret.length > 0)) return refusal("bad_signature", "no signing secret is configured");
    const timestamp = headers["x-slack-request-timestamp"];
    const signature = headers["x-slack-signature"];
    if (!timestamp || !signature) return refusal("missing_header", "X-Slack-Request-Timestamp and X-Slack-Signature are required");
    if (!/^\d{1,12}$/.test(timestamp)) return refusal("malformed", "X-Slack-Request-Timestamp is not a unix time");
    if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > SLACK_TIMESTAMP_TOLERANCE_SECONDS) return refusal("stale_timestamp", "the request timestamp is more than five minutes from now");
    if (!/^v0=[0-9a-f]{64}$/.test(signature)) return refusal("bad_signature", "X-Slack-Signature is not a v0 signature");
    if (raw.byteLength > MAX_BODY_BYTES) return refusal("malformed", "the body is too large");
    if (!verifies(secrets, timestamp, raw, signature)) return refusal("bad_signature", "X-Slack-Signature does not verify");

    // Authentic from here on; the body is still checked for shape.
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      return refusal("malformed", "the body is not UTF-8");
    }
    const retry = headers["x-slack-retry-num"];
    const retryNum = retry && /^\d{1,3}$/.test(retry) ? Number(retry) : null;
    const retryReason = typeof headers["x-slack-retry-reason"] === "string" && /^[a-z_]{1,64}$/.test(headers["x-slack-retry-reason"]) ? headers["x-slack-retry-reason"] : null;
    const contentType = (headers["content-type"] ?? "").toLowerCase();
    const sentAt = new Date(Number(timestamp) * 1000).toISOString();

    let body: Record<string, any>;
    let kind: SlackInboundPayload["kind"];
    if (contentType.startsWith("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(text);
      const payload = form.get("payload");
      // Slash commands (form fields without `payload`) are not supported by this package.
      if (payload === null) return refusal("malformed", "a form request without an interaction payload (slash commands are not supported)");
      try {
        body = JSON.parse(payload);
      } catch {
        return refusal("malformed", "the interaction payload is not JSON");
      }
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.type !== "string") return refusal("malformed", "not a Slack interaction payload");
      kind = "interaction";
    } else {
      try {
        body = JSON.parse(text);
      } catch {
        return refusal("malformed", "the body is not JSON");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return refusal("malformed", "not a Slack Events API request");
      if (body.type === "url_verification" || body.type === "event_callback" || body.type === "app_rate_limited") kind = body.type;
      else return refusal("malformed", "not a Slack Events API request type");
    }

    let id: string;
    let type: string;
    let occurredAt = sentAt;
    if (kind === "url_verification") {
      if (typeof body.challenge !== "string" || !body.challenge || body.challenge.length > 1024) return refusal("malformed", "url_verification without a challenge");
      id = `challenge.${digest(body.challenge)}`;
      type = "url_verification";
    } else if (kind === "event_callback") {
      if (typeof body.event_id !== "string" || !ID.test(body.event_id)) return refusal("malformed", "event_callback without an event_id");
      if (!body.event || typeof body.event !== "object" || typeof body.event.type !== "string") return refusal("malformed", "event_callback without an event");
      id = body.event_id;
      type = body.event.type;
      if (typeof body.event_time === "number" && Number.isFinite(body.event_time)) occurredAt = new Date(body.event_time * 1000).toISOString();
    } else if (kind === "app_rate_limited") {
      id = `rate_limited.${digest(text)}`;
      type = "app_rate_limited";
    } else {
      // An interaction's trigger_id is unique per user action; without one, the body itself identifies the request.
      id = typeof body.trigger_id === "string" && ID.test(body.trigger_id) ? `interaction.${body.trigger_id}` : `interaction.${digest(text)}`;
      type = body.type as string;
    }
    const payload: SlackInboundPayload = { kind, body: stripSecrets(body) as Record<string, unknown>, retryNum, retryReason };
    return { id, type, occurredAt, payload: payload as unknown as JsonValue };
  } catch (error) {
    return refusal("malformed", `the request could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The normalized events, by name (prefixed `slack.` by `normalize`). The full envelope is the host's inbound event record. */
export const SLACK_EVENTS = {
  /** An Events API event (`event_callback`). */
  event: eventData,
  /** An interactivity request (block action, view submission, shortcut, ...). */
  interaction: interactionData,
  /** Slack's endpoint check. */
  url_verification: urlVerificationData
} as const;

const strOrNull = (value: unknown) => (typeof value === "string" && value ? value : null);

export function normalizeSlackEvent(event: ProviderWebhookEvent): NormalizedProviderEvent {
  const payload = (event.payload ?? {}) as unknown as SlackInboundPayload;
  const body = (payload.body ?? {}) as Record<string, any>;
  if (payload.kind === "url_verification") return { type: "slack.url_verification", data: {} };
  if (payload.kind === "interaction") {
    return { type: "slack.interaction", data: { interactionType: String(body.type), teamId: strOrNull(body.team?.id), appId: strOrNull(body.api_app_id), userId: strOrNull(body.user?.id) } };
  }
  return {
    type: "slack.event",
    data: {
      eventType: String(event.type), eventId: event.id, teamId: strOrNull(body.team_id), appId: strOrNull(body.api_app_id),
      eventTime: typeof body.event_time === "number" && Number.isInteger(body.event_time) ? body.event_time : null, retryNum: payload.retryNum ?? null
    }
  };
}
