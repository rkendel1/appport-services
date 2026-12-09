/**
 * Slack operations as `appport.provider/2` capabilities.
 *
 * Two kinds of connection, one provider:
 *   - a **workspace installation** (owner `application`): the bot token Slack issues when an administrator installs
 *     the app into a workspace. It acts as the app's bot user, in the channels the bot can see.
 *   - a **person authorization** (owner `person`): a user token for one person, acting as that person.
 * Neither grants anything by itself: AuthBoundry decides each call, and each capability declares the Slack scopes
 * any one of which it needs (`attributes.oauthScopes`), so a connection granted less is refused before any request.
 * Slack enforces the rest (a bot that is not a channel member cannot read it, `not_in_channel`).
 */
import { providerCapability, ProviderError, type ProviderCallContext, type ProviderCapability } from "@appport/core";
import type { Infer, Schema } from "@appport/schema";

import { messageReference, nextCursor, slackCall, type SlackObject, type SlackRuntime } from "./http.js";
import * as S from "./schemas.js";

type Ctx = ProviderCallContext<SlackRuntime>;

/** The Slack OAuth scopes this package uses (bot scopes unless noted). */
export const SCOPES = {
  teamRead: "team:read",
  channelsRead: "channels:read",
  groupsRead: "groups:read",
  imRead: "im:read",
  mpimRead: "mpim:read",
  channelsJoin: "channels:join",
  /** User-token scope for joining as the person. */
  channelsWrite: "channels:write",
  channelsHistory: "channels:history",
  groupsHistory: "groups:history",
  imHistory: "im:history",
  mpimHistory: "mpim:history",
  chatWrite: "chat:write",
  usersRead: "users:read",
  usersReadEmail: "users:read.email",
  usersProfileRead: "users.profile:read",
  /** User-token only: Slack does not offer message search to bot tokens. */
  searchRead: "search:read"
} as const;

const CONVERSATIONS_READ = [SCOPES.channelsRead, SCOPES.groupsRead, SCOPES.imRead, SCOPES.mpimRead];
const HISTORY = [SCOPES.channelsHistory, SCOPES.groupsHistory, SCOPES.imHistory, SCOPES.mpimHistory];
const TYPE_SCOPE: Record<string, string> = { public_channel: SCOPES.channelsRead, private_channel: SCOPES.groupsRead, im: SCOPES.imRead, mpim: SCOPES.mpimRead };

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const int = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);

function invalid(message: string, reason?: string): ProviderError {
  return new ProviderError(message, { code: "INVALID_REQUEST", retryable: false, outcome: "failed", ...(reason ? { details: { reason } } : {}) });
}

/** Search and other person-only operations: a workspace (bot) connection is refused before any request. */
function requirePerson(context: Ctx, capability: string): void {
  if (context.connection?.owner === "application") throw new ProviderError(`${capability} needs a person's user-token connection; a workspace installation's bot token cannot do it`, { code: "FORBIDDEN", retryable: false, outcome: "failed", details: { reason: "user_token_required" } });
}

// ── Projections ──────────────────────────────────────────────────────────────────────────────────

export function toChannel(o: SlackObject): S.SlackChannel {
  return {
    id: String(o.id),
    name: str(o.name),
    isChannel: o.is_channel === true,
    isPrivate: o.is_private === true || o.is_group === true,
    isIm: o.is_im === true,
    isMpim: o.is_mpim === true,
    isArchived: o.is_archived === true,
    isMember: o.is_member === true,
    topic: str(o.topic?.value),
    purpose: str(o.purpose?.value),
    memberCount: int(o.num_members),
    created: int(o.created)
  };
}

export function toMessage(o: SlackObject): S.SlackMessage {
  const metadata = o.metadata && typeof o.metadata.event_type === "string" ? { eventType: o.metadata.event_type as string, payload: (o.metadata.event_payload ?? {}) as Record<string, unknown> } : null;
  return {
    ts: String(o.ts), threadTs: str(o.thread_ts), type: String(o.type ?? "message"), subtype: str(o.subtype), user: str(o.user), botId: str(o.bot_id),
    text: typeof o.text === "string" ? o.text : null, replyCount: int(o.reply_count), edited: Boolean(o.edited), metadata
  };
}

export function toUser(o: SlackObject): S.SlackUser {
  return {
    id: String(o.id), teamId: str(o.team_id), name: str(o.name), realName: str(o.real_name ?? o.profile?.real_name), displayName: str(o.profile?.display_name),
    email: str(o.profile?.email), isBot: o.is_bot === true, isAdmin: o.is_admin === true, deleted: o.deleted === true, tz: str(o.tz)
  };
}

// ── Capability builder ───────────────────────────────────────────────────────────────────────────

function op<I extends Schema, O extends Schema>(options: {
  name: string;
  description: string;
  input: I;
  output: O;
  effect: "consequential" | "observation";
  permission: "slack.read" | "slack.write";
  authority: string;
  scopes?: readonly string[];
  idempotency?: true;
  unverifiable?: string;
  handler: (input: Infer<I>, context: Ctx) => Promise<Infer<O>>;
}): ProviderCapability<SlackRuntime> {
  return providerCapability<SlackRuntime, Infer<I>, Infer<O>>({
    name: options.name,
    version: 1,
    description: options.description,
    input: options.input as never,
    output: options.output as never,
    effect: options.effect,
    authorization: [options.permission],
    authority: options.authority,
    attributes: options.scopes ? { oauthScopes: [...options.scopes] } : {},
    ...(options.idempotency ? { idempotency: { required: true } } : {}),
    ...(options.unverifiable ? { unverifiable: options.unverifiable } : {}),
    handler: options.handler
  });
}

const call = (context: Ctx, method: string, args: Record<string, any>, consequential = false, accept?: readonly string[]) =>
  slackCall(context.connection!, context.provider.runtime, method, args, { consequential, ...(accept ? { accept } : {}) });

// ── Identity and workspace ───────────────────────────────────────────────────────────────────────

export const identityGet = op({
  name: "slack.identity.get",
  description: "Who this connection acts as: the workspace, and the bot user (workspace installation) or the person (user authorization). Slack auth.test; needs no scope.",
  input: S.identityInput,
  output: S.identityOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.identity.read",
  async handler(_input, context) {
    const { body } = await call(context, "auth.test", {});
    return {
      teamId: String(body.team_id), team: str(body.team), userId: String(body.user_id), botId: str(body.bot_id), url: str(body.url),
      enterpriseId: str(body.enterprise_id), tokenKind: body.bot_id ? "bot" as const : "user" as const
    };
  }
});

export const workspaceGet = op({
  name: "slack.workspace.get",
  description: "The connected workspace (Slack team.info).",
  input: S.workspaceInput,
  output: S.workspaceOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.workspace.read",
  scopes: [SCOPES.teamRead],
  async handler(_input, context) {
    const { body } = await call(context, "team.info", {});
    const team = body.team ?? {};
    return { id: String(team.id), name: str(team.name), domain: str(team.domain), emailDomain: str(team.email_domain), enterpriseId: str(team.enterprise_id) };
  }
});

// ── Channels ─────────────────────────────────────────────────────────────────────────────────────

export const channelsList = op({
  name: "slack.channels.list",
  description: "Conversations this connection can see, by type (default public channels). Each type needs its own scope; Slack refuses a type without it (missing_scope). Paged by cursor.",
  input: S.channelsListInput,
  output: S.channelsListOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.channels.read",
  scopes: CONVERSATIONS_READ,
  async handler(input, context) {
    const types = input.types ?? ["public_channel"];
    const { body } = await call(context, "conversations.list", { types: types.join(","), exclude_archived: input.excludeArchived, cursor: input.cursor, limit: input.limit });
    return { items: (body.channels ?? []).map(toChannel), nextCursor: nextCursor(body) };
  }
});

export const channelsGet = op({
  name: "slack.channels.get",
  description: "One conversation's details (conversations.info).",
  input: S.channelGetInput,
  output: S.channelGetOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.channels.read",
  scopes: CONVERSATIONS_READ,
  async handler(input, context) {
    const { body } = await call(context, "conversations.info", { channel: input.channel, include_num_members: true });
    return toChannel(body.channel ?? {});
  }
});

export const channelsMembers = op({
  name: "slack.channels.members",
  description: "Member user ids of a conversation (conversations.members). Paged by cursor.",
  input: S.channelMembersInput,
  output: S.channelMembersOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.channels.read",
  scopes: CONVERSATIONS_READ,
  async handler(input, context) {
    const { body } = await call(context, "conversations.members", { channel: input.channel, cursor: input.cursor, limit: input.limit });
    return { members: (body.members ?? []).filter((m: unknown) => typeof m === "string"), nextCursor: nextCursor(body) };
  }
});

export const channelsJoin = op({
  name: "slack.channels.join",
  description: "Join a public channel (conversations.join): the bot with channels:join, or the person with channels:write. Private channels need an invitation; Slack refuses them.",
  input: S.channelJoinInput,
  output: S.channelJoinOutput,
  effect: "consequential",
  permission: "slack.write",
  authority: "slack.channels.join",
  scopes: [SCOPES.channelsJoin, SCOPES.channelsWrite],
  idempotency: true,
  unverifiable: "Joining is idempotent: re-issue it; a channel already joined answers alreadyMember",
  async handler(input, context) {
    await context.effect.begin({ channel: input.channel });
    const { body } = await call(context, "conversations.join", { channel: input.channel }, true);
    return { channel: toChannel(body.channel ?? { id: input.channel }), alreadyMember: body.warning === "already_in_channel" };
  }
});

// ── Messages ─────────────────────────────────────────────────────────────────────────────────────

export const messagesSend = op({
  name: "slack.messages.send",
  description: "Send a message to a conversation, or a reply in a thread (threadTs). The message carries metadata `appport_message` with a reference derived from the idempotency key.",
  input: S.messageSendInput,
  output: S.messageSendOutput,
  effect: "consequential",
  permission: "slack.write",
  authority: "slack.messages.send",
  scopes: [SCOPES.chatWrite],
  idempotency: true,
  unverifiable: "Slack has no idempotency key for chat.postMessage. After a lost answer, look for a message whose metadata appport_message.reference equals the reference of this idempotency key (slack.messages.history with includeMetadata) before sending again",
  async handler(input, context) {
    const reference = messageReference(context.idempotencyKey!);
    await context.effect.begin({ channel: input.channel, reference });
    const { body } = await call(context, "chat.postMessage", {
      channel: input.channel, text: input.text, blocks: input.blocks, thread_ts: input.threadTs, reply_broadcast: input.replyBroadcast, unfurl_links: input.unfurlLinks,
      metadata: { event_type: "appport_message", event_payload: { reference } }
    }, true);
    return { channel: String(body.channel ?? input.channel), ts: String(body.ts), threadTs: str(body.message?.thread_ts) ?? input.threadTs ?? null, reference };
  }
});

export const messagesUpdate = op({
  name: "slack.messages.update",
  description: "Edit a message this connection sent (chat.update). Slack refuses other authors' messages (cant_update_message).",
  input: S.messageUpdateInput,
  output: S.messageUpdateOutput,
  effect: "consequential",
  permission: "slack.write",
  authority: "slack.messages.update",
  scopes: [SCOPES.chatWrite],
  idempotency: true,
  unverifiable: "A later edit can change the same message, so reading it cannot prove this edit applied; re-sending the same edit is harmless",
  async handler(input, context) {
    if (input.text === undefined && input.blocks === undefined) throw invalid("text or blocks is required");
    await context.effect.begin({ channel: input.channel, ts: input.ts });
    const { body } = await call(context, "chat.update", { channel: input.channel, ts: input.ts, text: input.text, blocks: input.blocks }, true);
    return { channel: String(body.channel ?? input.channel), ts: String(body.ts ?? input.ts), text: str(body.text) };
  }
});

export const messagesDelete = op({
  name: "slack.messages.delete",
  description: "Delete a message this connection sent (chat.delete). Idempotent: a message already gone answers alreadyDeleted.",
  input: S.messageDeleteInput,
  output: S.messageDeleteOutput,
  effect: "consequential",
  permission: "slack.write",
  authority: "slack.messages.delete",
  scopes: [SCOPES.chatWrite],
  idempotency: true,
  unverifiable: "Re-issue the delete: it is idempotent, and a message already gone answers alreadyDeleted",
  async handler(input, context) {
    await context.effect.begin({ channel: input.channel, ts: input.ts });
    const { body } = await call(context, "chat.delete", { channel: input.channel, ts: input.ts }, true, ["message_not_found"]);
    return { deleted: true, alreadyDeleted: body.ok !== true };
  }
});

export const messagesHistory = op({
  name: "slack.messages.history",
  description: "Messages of a conversation this connection is a member of (conversations.history), newest first. Paged by cursor.",
  input: S.historyInput,
  output: S.historyOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.messages.read",
  scopes: HISTORY,
  async handler(input, context) {
    const { body } = await call(context, "conversations.history", {
      channel: input.channel, oldest: input.oldest, latest: input.latest, inclusive: input.inclusive, include_all_metadata: input.includeMetadata, cursor: input.cursor, limit: input.limit
    });
    return { messages: (body.messages ?? []).map(toMessage), hasMore: body.has_more === true, nextCursor: nextCursor(body) };
  }
});

export const messagesReplies = op({
  name: "slack.messages.replies",
  description: "A thread: its parent and replies (conversations.replies). Paged by cursor.",
  input: S.repliesInput,
  output: S.repliesOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.messages.read",
  scopes: HISTORY,
  async handler(input, context) {
    const { body } = await call(context, "conversations.replies", { channel: input.channel, ts: input.threadTs, cursor: input.cursor, limit: input.limit });
    return { messages: (body.messages ?? []).map(toMessage), hasMore: body.has_more === true, nextCursor: nextCursor(body) };
  }
});

export const messagesSearch = op({
  name: "slack.messages.search",
  description: "Search messages as the person (search.messages). User-token connections only: Slack offers no search to bot tokens. Results are what that person can see.",
  input: S.searchInput,
  output: S.searchOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.messages.search",
  scopes: [SCOPES.searchRead],
  async handler(input, context) {
    requirePerson(context, "slack.messages.search");
    const { body } = await call(context, "search.messages", { query: input.query, sort: input.sort, sort_dir: input.sortDir, count: input.count, page: input.page });
    const messages = body.messages ?? {};
    const paging = messages.paging ?? messages.pagination ?? {};
    return {
      matches: (messages.matches ?? []).map((m: SlackObject) => ({ channel: str(m.channel?.id), ts: String(m.ts), user: str(m.user), text: typeof m.text === "string" ? m.text : null, permalink: str(m.permalink) })),
      total: int(messages.total) ?? 0, page: int(paging.page) ?? 1, pages: int(paging.pages) ?? 1
    };
  }
});

// ── Users ────────────────────────────────────────────────────────────────────────────────────────

export const usersGet = op({
  name: "slack.users.get",
  description: "A user (users.info). email is present only with users:read.email.",
  input: S.userGetInput,
  output: S.userGetOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.users.read",
  scopes: [SCOPES.usersRead],
  async handler(input, context) {
    const { body } = await call(context, "users.info", { user: input.user });
    return toUser(body.user ?? {});
  }
});

export const usersLookup = op({
  name: "slack.users.lookup",
  description: "Resolve a user id from an e-mail address (users.lookupByEmail).",
  input: S.userLookupInput,
  output: S.userLookupOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.users.read",
  scopes: [SCOPES.usersReadEmail],
  async handler(input, context) {
    const { body } = await call(context, "users.lookupByEmail", { email: input.email });
    return toUser(body.user ?? {});
  }
});

export const usersProfile = op({
  name: "slack.users.profile",
  description: "A user's profile (users.profile.get); without user, the token's own user.",
  input: S.profileGetInput,
  output: S.profileGetOutput,
  effect: "observation",
  permission: "slack.read",
  authority: "slack.users.read",
  scopes: [SCOPES.usersProfileRead],
  async handler(input, context) {
    const { body } = await call(context, "users.profile.get", { user: input.user });
    const p = body.profile ?? {};
    return { realName: str(p.real_name), displayName: str(p.display_name), title: str(p.title), email: str(p.email), phone: str(p.phone), statusText: str(p.status_text), statusEmoji: str(p.status_emoji), tz: str(p.tz) };
  }
});

export const capabilities = [identityGet, workspaceGet, channelsList, channelsGet, channelsMembers, channelsJoin, messagesSend, messagesUpdate, messagesDelete, messagesHistory, messagesReplies, messagesSearch, usersGet, usersLookup, usersProfile];

/** The scope each conversation type needs for `slack.channels.list` (for callers choosing types). */
export const CONVERSATION_TYPE_SCOPES = Object.freeze({ ...TYPE_SCOPE });
