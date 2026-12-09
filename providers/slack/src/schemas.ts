/**
 * Typed shapes of the Slack operations. Inputs use AppPort names mapped one-to-one onto Web API arguments; outputs
 * are projections onto the declared fields: a caller depends on nothing undeclared.
 */
import { s, type Infer } from "@appport/schema";

const nstr = () => s.nullable(s.string());
const channelId = () => s.string({ pattern: "^[A-Z0-9]{2,40}$", description: "A Slack conversation id (C…, G…, D…)" });
const userId = () => s.string({ pattern: "^[A-Z0-9]{2,40}$", description: "A Slack user id (U… or W…)" });
const ts = () => s.string({ pattern: "^\\d{1,12}\\.\\d{1,8}$", description: "A Slack message timestamp (its id within the conversation)" });
const cursor = () => s.optional(s.string({ minLength: 1, maxLength: 1024 }));
const limit = (max: number) => s.optional(s.integer({ minimum: 1, maximum: max }));

// ── Identity and workspace ───────────────────────────────────────────────────────────────────────

export const identityInput = s.object({});
export const identityOutput = s.object({
  teamId: s.string(),
  team: nstr(),
  userId: s.string({ description: "The token's user: the bot user for a workspace connection, the person for a user connection" }),
  botId: nstr(),
  url: nstr(),
  enterpriseId: nstr(),
  tokenKind: s.enum(["bot", "user"] as const)
});

export const workspaceInput = s.object({});
export const workspaceOutput = s.object({ id: s.string(), name: nstr(), domain: nstr(), emailDomain: nstr(), enterpriseId: nstr() });

// ── Channels ─────────────────────────────────────────────────────────────────────────────────────

export const channelObject = s.object({
  id: s.string(),
  name: nstr(),
  isChannel: s.boolean(),
  isPrivate: s.boolean(),
  isIm: s.boolean(),
  isMpim: s.boolean(),
  isArchived: s.boolean(),
  isMember: s.boolean(),
  topic: nstr(),
  purpose: nstr(),
  memberCount: s.nullable(s.integer()),
  created: s.nullable(s.integer())
});
export type SlackChannel = Infer<typeof channelObject>;

export const channelsListInput = s.object({
  /** Slack conversation types. Each needs its own read scope (public_channel → channels:read, private_channel → groups:read, im → im:read, mpim → mpim:read). */
  types: s.optional(s.array(s.enum(["public_channel", "private_channel", "im", "mpim"] as const), { minItems: 1, maxItems: 4 })),
  excludeArchived: s.optional(s.boolean()),
  cursor: cursor(),
  limit: limit(1000)
});
export const channelsListOutput = s.object({ items: s.array(channelObject), nextCursor: nstr() });

export const channelGetInput = s.object({ channel: channelId() });
export const channelGetOutput = channelObject;

export const channelMembersInput = s.object({ channel: channelId(), cursor: cursor(), limit: limit(1000) });
export const channelMembersOutput = s.object({ members: s.array(s.string()), nextCursor: nstr() });

export const channelJoinInput = s.object({ channel: channelId() });
export const channelJoinOutput = s.object({ channel: channelObject, alreadyMember: s.boolean() });

// ── Messages ─────────────────────────────────────────────────────────────────────────────────────

export const messageObject = s.object({
  ts: s.string(),
  threadTs: nstr(),
  type: s.string(),
  subtype: nstr(),
  user: nstr(),
  botId: nstr(),
  text: nstr(),
  replyCount: s.nullable(s.integer()),
  edited: s.boolean(),
  /** Message metadata (Slack `metadata`): `appport_message` carries the sending call's reference. */
  metadata: s.nullable(s.object({ eventType: s.string(), payload: s.record(s.unknown()) }))
});
export type SlackMessage = Infer<typeof messageObject>;

export const messageSendInput = s.object({
  channel: channelId(),
  text: s.string({ minLength: 1, maxLength: 40_000 }),
  /** Block Kit blocks (passed through as Slack documents them). */
  blocks: s.optional(s.array(s.record(s.unknown()), { maxItems: 50 })),
  /** Reply in this thread (the parent message's ts). */
  threadTs: s.optional(ts()),
  /** With threadTs: also post the reply to the channel. */
  replyBroadcast: s.optional(s.boolean()),
  unfurlLinks: s.optional(s.boolean())
});
export const messageSendOutput = s.object({ channel: s.string(), ts: s.string(), threadTs: nstr(), reference: s.string() });

export const messageUpdateInput = s.object({
  channel: channelId(),
  ts: ts(),
  text: s.optional(s.string({ minLength: 1, maxLength: 40_000 })),
  blocks: s.optional(s.array(s.record(s.unknown()), { maxItems: 50 }))
});
export const messageUpdateOutput = s.object({ channel: s.string(), ts: s.string(), text: nstr() });

export const messageDeleteInput = s.object({ channel: channelId(), ts: ts() });
export const messageDeleteOutput = s.object({ deleted: s.boolean(), alreadyDeleted: s.boolean() });

export const historyInput = s.object({
  channel: channelId(),
  oldest: s.optional(ts()),
  latest: s.optional(ts()),
  inclusive: s.optional(s.boolean()),
  includeMetadata: s.optional(s.boolean()),
  cursor: cursor(),
  limit: limit(999)
});
export const historyOutput = s.object({ messages: s.array(messageObject), hasMore: s.boolean(), nextCursor: nstr() });

export const repliesInput = s.object({ channel: channelId(), threadTs: ts(), cursor: cursor(), limit: limit(1000) });
export const repliesOutput = historyOutput;

export const searchInput = s.object({
  query: s.string({ minLength: 1, maxLength: 1000 }),
  sort: s.optional(s.enum(["score", "timestamp"] as const)),
  sortDir: s.optional(s.enum(["asc", "desc"] as const)),
  count: s.optional(s.integer({ minimum: 1, maximum: 100 })),
  page: s.optional(s.integer({ minimum: 1, maximum: 100 }))
});
export const searchOutput = s.object({
  matches: s.array(s.object({ channel: nstr(), ts: s.string(), user: nstr(), text: nstr(), permalink: nstr() })),
  total: s.integer(),
  page: s.integer(),
  pages: s.integer()
});

// ── Users ────────────────────────────────────────────────────────────────────────────────────────

export const userObject = s.object({
  id: s.string(),
  teamId: nstr(),
  name: nstr(),
  realName: nstr(),
  displayName: nstr(),
  /** Present only when the connection was granted users:read.email. */
  email: nstr(),
  isBot: s.boolean(),
  isAdmin: s.boolean(),
  deleted: s.boolean(),
  tz: nstr()
});
export type SlackUser = Infer<typeof userObject>;

export const userGetInput = s.object({ user: userId() });
export const userGetOutput = userObject;

export const userLookupInput = s.object({ email: s.string({ minLength: 3, maxLength: 320, pattern: "^[^@\\s]+@[^@\\s]+$" }) });
export const userLookupOutput = userObject;

export const profileGetInput = s.object({ user: s.optional(userId()) });
export const profileGetOutput = s.object({ realName: nstr(), displayName: nstr(), title: nstr(), email: nstr(), phone: nstr(), statusText: nstr(), statusEmoji: nstr(), tz: nstr() });

// ── Inbound (normalized webhook events) ──────────────────────────────────────────────────────────

export const eventData = s.object({
  eventType: s.string(),
  eventId: s.string(),
  teamId: nstr(),
  appId: nstr(),
  eventTime: s.nullable(s.integer()),
  retryNum: s.nullable(s.integer())
});
export const interactionData = s.object({ interactionType: s.string(), teamId: nstr(), appId: nstr(), userId: nstr() });
export const urlVerificationData = s.object({});
