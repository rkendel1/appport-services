/**
 * The Slack inbound event adapter a host registers (`events`): how a verified Slack request is classified for the
 * host's inbound event intake. Pure: it holds no state and no secret, and it decides nothing about authority.
 *
 *   url_verification   a challenge: answered 200 text/plain with the challenge, nothing recorded or delivered
 *   event_callback     an event: the workspaces it claims (team_id and each authorization's team_id) and the app
 *                      (`api_app_id`) are routing *candidates*; the host routes only to connections whose recorded
 *                      account matches
 *   interaction        an interaction (block action, view submission, ...): routed the same way (team.id), answered
 *                      synchronously by the application's interaction handler
 *   app_rate_limited   ignored (Slack is telling the app it dropped events; operators see it in the webhook evidence)
 *
 * `app_uninstalled` and `tokens_revoked` also report withdrawn credentials, so the host moves the matching connections to
 * reauthorization_required: everything routed (uninstall), or the connections whose bot user or person is named.
 *
 * Shape-compatible with the host's `ProviderEventAdapter`; this package does not depend on the host.
 */
import type { SlackInboundPayload } from "./webhooks.js";

export interface SlackEventEnvelope {
  readonly type: string;
  readonly eventId: string;
  readonly occurredAt: string | null;
  readonly actor: { readonly kind: string; readonly id: string } | null;
  readonly resource: { readonly kind: string; readonly id: string } | null;
  readonly source: Readonly<Record<string, unknown>>;
}

export type SlackEventClassification =
  | { readonly kind: "challenge"; readonly response: { readonly status: number; readonly contentType: string; readonly body: string } }
  | {
    readonly kind: "event" | "interaction";
    readonly accounts: readonly string[];
    readonly application?: string | null;
    readonly envelope: SlackEventEnvelope;
    readonly revokes?: { readonly all: true } | { readonly subjects: readonly string[] };
  }
  | { readonly kind: "ignore"; readonly reason: string };

export interface SlackEventAdapter {
  readonly kind: "events";
  readonly provider: "slack";
  classify(event: { readonly id: string; readonly type: string; readonly payload: unknown }): SlackEventClassification;
}

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const slackId = (value: unknown): string | null => (typeof value === "string" && SLACK_ID.test(value) ? value : null);
const TYPE_PART = /^[a-z][a-z0-9_]{0,63}$/;

function ids(values: unknown): string[] {
  return Array.isArray(values) ? values.map(slackId).filter((v): v is string => v !== null) : [];
}

function unique(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((v): v is string => v !== null))];
}

function occurred(seconds: unknown): string | null {
  const n = typeof seconds === "number" ? seconds : typeof seconds === "string" ? Number(seconds) : NaN;
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

/** `message`, `message.message_changed`, `channel_created`, ...: Slack's type, and a message's subtype. */
function eventType(event: Record<string, any>): string {
  const type = typeof event.type === "string" && TYPE_PART.test(event.type) ? event.type : "unknown";
  return typeof event.subtype === "string" && TYPE_PART.test(event.subtype) ? `${type}.${event.subtype}` : type;
}

function actorOf(event: Record<string, any>): SlackEventEnvelope["actor"] {
  const user = slackId(event.user) ?? slackId(event.user?.id);
  if (user) return { kind: "user", id: user };
  const bot = slackId(event.bot_id);
  return bot ? { kind: "bot", id: bot } : null;
}

function resourceOf(event: Record<string, any>, team: string | null): SlackEventEnvelope["resource"] {
  const channel = slackId(event.channel) ?? slackId(event.channel?.id) ?? slackId(event.item?.channel);
  if (channel) return { kind: "channel", id: channel };
  const user = slackId(event.user?.id) ?? slackId(event.user);
  if (user && (event.type === "user_change" || event.type === "team_join")) return { kind: "user", id: user };
  return team ? { kind: "workspace", id: team } : null;
}

export function classifySlackEvent(event: { readonly id: string; readonly type: string; readonly payload: unknown }): SlackEventClassification {
  const payload = (event.payload ?? {}) as Partial<SlackInboundPayload>;
  const body = (payload.body ?? {}) as Record<string, any>;
  switch (payload.kind) {
    case "url_verification":
      return typeof body.challenge === "string" && body.challenge
        ? { kind: "challenge", response: { status: 200, contentType: "text/plain", body: body.challenge } }
        : { kind: "ignore", reason: "url_verification_without_challenge" };
    case "app_rate_limited":
      return { kind: "ignore", reason: "app_rate_limited" };
    case "event_callback": {
      const inner = (body.event ?? {}) as Record<string, any>;
      const team = slackId(body.team_id);
      const accounts = unique([team, ...((Array.isArray(body.authorizations) ? body.authorizations : []) as Record<string, any>[]).map((a) => slackId(a?.team_id))]);
      const type = eventType(inner);
      let revokes: { all: true } | { subjects: string[] } | undefined;
      if (inner.type === "app_uninstalled") revokes = { all: true };
      else if (inner.type === "tokens_revoked") revokes = { subjects: unique([...ids(inner.tokens?.oauth), ...ids(inner.tokens?.bot)]) };
      return {
        kind: "event",
        accounts,
        application: slackId(body.api_app_id),
        envelope: { type, eventId: event.id, occurredAt: occurred(body.event_time) ?? occurred(inner.event_ts), actor: actorOf(inner), resource: resourceOf(inner, team), source: body },
        ...(revokes ? { revokes } : {})
      };
    }
    case "interaction": {
      const team = slackId(body.team?.id) ?? slackId(body.user?.team_id);
      const type = typeof body.type === "string" && TYPE_PART.test(body.type) ? body.type : "unknown";
      const user = slackId(body.user?.id);
      const channel = slackId(body.channel?.id) ?? slackId(body.container?.channel_id);
      const view = typeof body.view?.id === "string" && SLACK_ID.test(body.view.id) ? body.view.id : null;
      return {
        kind: "interaction",
        accounts: unique([team]),
        application: slackId(body.api_app_id),
        envelope: {
          type, eventId: event.id, occurredAt: occurred(body.action_ts ?? body.actions?.[0]?.action_ts),
          actor: user ? { kind: "user", id: user } : null,
          resource: channel ? { kind: "channel", id: channel } : view ? { kind: "view", id: view } : team ? { kind: "workspace", id: team } : null,
          source: body
        }
      };
    }
    default:
      return { kind: "ignore", reason: "not_a_slack_request" };
  }
}

/** The adapter a host registers: `{ provider: slack, events: slackEvents, ... }`. */
export const slackEvents: SlackEventAdapter = Object.freeze({ kind: "events" as const, provider: "slack" as const, classify: classifySlackEvent });
