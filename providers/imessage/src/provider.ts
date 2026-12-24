/**
 * `@appport/imessage`: iMessage as an AppPort provider (`appport.provider/2`), hosted like `@appport/physical`: the
 * operator's configuration names the accounts, the host starts it once, and it is decided per call who may use which.
 *
 * It never sees an Apple credential. Each account's connection to Apple belongs to a bridge process beside it.
 *
 * `imessage` carries text. `imessageProvider({ storage })` carries attachments too, which need a place to be kept.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, providerCapability, type ProviderCallContext, type ProviderDefinition } from "@appport/core";
import { s, type Infer, type Schema } from "@appport/schema";
import { Accounts, type AttachmentOptions, type Caller, type Target } from "./accounts.js";
import type { AttachmentInput, AttachmentStorage } from "./attachments.js";
import { accountSchema, actedSchema, ACTS, attachmentSchema, ATTACHMENT_EVENT_TYPES, changedSchema, conversationDetailSchema, deliverySchema, EVENT_TYPES, eventSchemaFor, markedSchema, MAX_PEOPLE, observed, participantSchema, REACTIONS, readReceiptsSchema, recipient, sendingSchema, sentSchema, typingSchema, typingSentSchema, type Act, type Reaction } from "./contract.js";
import { TYPING_SECONDS } from "./presence.js";

export const IMESSAGE_PROVIDER_VERSION = "0.1.0";

export interface ImessageRuntime { readonly accounts: Accounts }

/** By the name applications use. */
const configured = {
  accounts: s.record(s.object({
    socket: s.string({ minLength: 1, description: "The path of the bridge's local socket" }),
    tenant: s.optional(s.string({ minLength: 1, description: "The one tenant that may use the account. Without it, only callers that work in no tenant" }))
  })),
  typingSeconds: s.optional(s.integer({ minimum: 5, maximum: 600, description: `How long someone counts as typing after they started, if nothing says that they stopped. Default ${TYPING_SECONDS}. Apple's protocol names no such time as far as is known, so it is this application's to choose` }))
};
export const imessageConfiguration = s.object(configured);
export type ImessageConfiguration = Infer<typeof imessageConfiguration>;
export const attachmentConfiguration = s.object({
  ...configured,
  attachments: s.optional(s.object({
    maxBytes: s.optional(s.integer({ minimum: 1, description: "The largest attachment, in either direction. Default 100 MiB" })),
    types: s.optional(s.array(s.string({ minLength: 3, description: "A content type to take and to send, as `image/*` or `application/pdf`. Without any, all are" })))
  }))
});
export type AttachmentConfiguration = Infer<typeof attachmentConfiguration>;

type Context = ProviderCallContext<ImessageRuntime>;
const accounts = (context: Context) => context.provider.runtime.accounts;
const callerOf = (context: Context): Caller => ({ principal: context.principal ?? context.session?.principal, signal: context.signal, deadline: context.deadline });
const account = () => s.string({ minLength: 1, maxLength: 100, description: "The account to use, as `imessage.accounts.list` names it" });
const attachmentId = () => s.string({ minLength: 1, maxLength: 64, description: "As a message or an event names it" });
const conversation = () => s.string({ minLength: 1, maxLength: 254, description: "A conversation's `id`, as the conversation capabilities, messages and events name it" });
const people = (minItems: number) => s.array(recipient(), { minItems, maxItems: MAX_PEOPLE - 1 });
const page = { cursor: s.optional(s.string({ maxLength: 400, description: "From the page before" })), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })) };
/** AppPort Services tells its policy which account is asked for, so it can grant one and not another; and one conversation of it. */
const BY_ACCOUNT = { authorizationInputs: ["account"] };
const BY_CONVERSATION = { authorizationInputs: ["account", "conversation"] };

/** What each refusal means, in the contract's own terms, so a client need not know this provider to know whether to try again. */
const FAILURES = [
  { code: "imessage.UNAVAILABLE", retry: "safe", effect: "none", description: "The account is not connected now; nothing was sent" },
  { code: "imessage.NOT_REACHABLE", retry: "safe", effect: "none", description: "A recipient cannot receive iMessage; nothing was sent to anyone" },
  { code: "imessage.NOT_SENT", retry: "safe", effect: "none", description: "It could not be prepared for a recipient's device; nothing was sent" },
  { code: "imessage.REJECTED", retry: "safe", effect: "none", description: "Apple refused it" }
] as const;
const UNKNOWN_CONVERSATION = { code: "imessage.UNKNOWN_CONVERSATION", retry: "safe", effect: "none", description: "Nothing has been seen of this conversation, or this participant, by the account's device; nothing was sent" } as const;
const refused = (code: string, description: string) => ({ code: `imessage.${code}`, retry: "safe", effect: "none", description: `${description}; nothing was sent` }) as const;
const NOT_OFFERED = refused("NOT_OFFERED", "What runs this account does not offer it. `imessage.accounts.list` says under `interactions` what it does");
const NOT_A_MEMBER = refused("NOT_A_MEMBER", "The account is no longer in this group");
/** What a change of a group may meet, by Apple's own rules. */
const CHANGE_REFUSED = [
  UNKNOWN_CONVERSATION, NOT_A_MEMBER, refused("NOT_A_GROUP", "This is a conversation with one person"),
  refused("BUSY", "The group is being changed, or was in the meantime, so look who is in it and ask again")
];
/** What doing something to a message may meet. */
const TARGET_REFUSED = [
  UNKNOWN_CONVERSATION, NOT_A_MEMBER, NOT_OFFERED,
  refused("UNKNOWN_MESSAGE", "The account's device knows of no such message in this conversation, or no longer: it does for 30 days"),
  refused("MESSAGE_UNSENT", "The message was taken back")
];
const MESSAGE_BUSY = refused("BUSY", "Something else is being done to this message, and it is not known yet what becomes of that");
const OWN_REFUSED = [
  refused("NOT_OWN_MESSAGE", "The account did not send this message over AppPort"), refused("UNSUPPORTED_MESSAGE", "It cannot be done to a message of this kind: only a text by itself can be edited, and only a message of one part be taken back"),
  refused("TOO_LATE", "Apple allows it for 15 minutes (edit) or 2 minutes (unsend) after the message was sent"), MESSAGE_BUSY
];
const ADD_REFUSED = [refused("ALREADY_IN_GROUP", "Someone to be added is in the group, as `participants` says"), refused("GROUP_TOO_SMALL", "Apple adds people only to a group of three or more"), refused("GROUP_TOO_LARGE", `A group has at most ${MAX_PEOPLE} people`)];
const REMOVE_REFUSED = [refused("NOT_IN_GROUP", "Someone to be removed is not in the group, as `participants` says"), refused("GROUP_TOO_SMALL", "Apple removes people only from a group of four or more")];
const UPLOAD_FAILED = { code: "imessage.UPLOAD_FAILED", retry: "safe", effect: "none", description: "An attachment could not be handed to Apple; nothing was sent" } as const;

const TEXT = () => s.string({ minLength: 1, maxLength: 20_000 });
const ATTACHMENTS = () => s.array(s.object({
  /** A file of the application that the caller may read, by the reference that an upload or an event gave for it. */
  file: s.blob(),
  name: s.optional(s.string({ minLength: 1, maxLength: 200, description: "Instead of the file's own" }))
}), { minItems: 1, maxItems: 10 });

/** Adding people to a group and removing them: the same but for the word. */
const membership = (how: "add" | "remove") => providerCapability<ImessageRuntime, any, any>({
  name: `imessage.groups.participants.${how}`, version: 1, effect: "consequential", authorization: ["imessage.groups.modify"], authority: "imessage.groups.modify", attributes: BY_CONVERSATION,
  description: `${how === "add" ? "Adds people to a group. Apple allows it in a group of three or more, the account included. Nothing of what was said before is sent to them" : "Removes people from a group. Apple allows it in a group of four or more, the account included. The account itself cannot leave a group here"}. Everyone in the group is told. \`accepted\` means that Apple took the change to deliver it, not that every device has followed it. The idempotency key names this one change: asked again with it, it is not made twice.`,
  idempotency: { required: true }, timeoutMs: 90_000,
  input: s.object({ account: account(), conversation: conversation(), participants: people(1) }), output: changedSchema,
  integration: { effects: [{ type: "imessage.group.membership", description: how === "add" ? "People are added to a group" : "People are removed from a group" }], failures: [...FAILURES, ...CHANGE_REFUSED, ...(how === "add" ? ADD_REFUSED : REMOVE_REFUSED)].map((f) => ({ ...f })) },
  handler: (input: { account: string; conversation: string; participants: string[] }, context: Context) => accounts(context).change(callerOf(context), how, input, context.idempotencyKey!, context.effect),
  verify: (call, { runtime }) => runtime.accounts.verify(call)
});

const messageId = () => s.string({ minLength: 1, maxLength: 64, description: "The message's id, as the event that brought it or the call that sent it named it" });
/** Something done to a message that there is already. Each has a permission of its own, called what it is. */
const interaction = <I extends Target>(what: "react" | "reply" | "edit" | "unsend", o: { description: string; input: Record<string, Schema<any>>; effect: { type: string; description: string }; refused: ReadonlyArray<ReturnType<typeof refused>>; timeoutMs?: number }) => providerCapability<ImessageRuntime, any, any>({
  name: `imessage.messages.${what}`, version: 1, effect: "consequential", authorization: [`imessage.messages.${what}`], authority: `imessage.messages.${what}`, attributes: BY_CONVERSATION,
  description: `${o.description} \`accepted\` means that Apple took it to deliver it, not that every device shows it. The idempotency key names this one act: asked again with it, it is not done twice, and an outcome that is not known is not tried again.`,
  idempotency: { required: true }, timeoutMs: o.timeoutMs ?? 90_000,
  input: s.object({ account: account(), conversation: conversation(), message: messageId(), ...o.input }), output: actedSchema,
  integration: { effects: [o.effect], failures: [...FAILURES, ...TARGET_REFUSED, ...o.refused].map((f) => ({ ...f })) },
  handler: (input: I, context: Context) => (accounts(context)[what] as (...of: any[]) => Promise<unknown>)(callerOf(context), input, context.idempotencyKey!, context.effect),
  verify: (call, { runtime }) => runtime.accounts.verify(call)
});

const NOT_CONNECTED = { code: "imessage.UNAVAILABLE", retry: "safe", effect: "none", description: "What runs this account does not answer now" } as const;
const NOT_KNOWN = { code: "imessage.UNKNOWN_MESSAGE", retry: "safe", effect: "none", description: "The account's device knows of no such message, or no longer: it does for 30 days" } as const;
/** What the account says of itself while it is so. Asked for by name, never a consequence of something else, and never said again by itself. */
const OVER = "It is not tried again, and nothing is kept to be sent later. The idempotency key names this one time: asked again with it, nothing is sent.";
const typing = (how: "start" | "stop") => providerCapability<ImessageRuntime, any, any>({
  name: `imessage.presence.typing.${how}`, version: 1, effect: "consequential", authorization: ["imessage.presence.typing.send"], authority: "imessage.presence.typing.send", attributes: BY_CONVERSATION,
  description: `${how === "start" ? "Shows everyone in a conversation that the account is typing. Whoever starts has to stop: nothing here does it for them, and nothing is known of how long a device goes on showing it" : "Shows everyone in a conversation that the account has stopped typing"}. \`accepted\` means that Apple took it, \`dispatched\` that it went out and Apple has not answered. Neither says that anyone was shown it. ${OVER} Sending a message does not do this by itself.`,
  idempotency: { required: true }, timeoutMs: 40_000, unverifiable: "Nobody says whether a typing indicator was shown, and it is over soon",
  input: s.object({ account: account(), conversation: conversation() }), output: typingSentSchema,
  integration: { effects: [{ type: "imessage.presence.typing", description: how === "start" ? "People see that the account is typing" : "People do not see any more that the account is typing" }], failures: [...FAILURES, UNKNOWN_CONVERSATION, NOT_A_MEMBER, NOT_OFFERED, refused("SUPERSEDED", "Another call said since then that the account types, or has stopped")].map((f) => ({ ...f })) },
  handler: (input: { account: string; conversation: string }, context: Context) => accounts(context).type(callerOf(context), how === "start", input, context.effect)
});

const capabilities = (attachments: boolean) => [
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.accounts.list", version: 1, effect: "observation", authorization: ["imessage.read"],
    description: "The iMessage accounts the caller may use, and whether each is connected.",
    input: s.object({}), output: s.object({ items: s.array(accountSchema) }),
    handler: (_input: unknown, context: Context) => accounts(context).list(callerOf(context))
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.recipients.resolve", version: 1, effect: "observation", authorization: ["imessage.recipients.resolve"], attributes: BY_ACCOUNT,
    description: "Whether people can receive iMessage, by phone number or email address. Asks Apple; sends nothing to them.",
    input: s.object({ account: account(), recipients: s.array(recipient(), { minItems: 1, maxItems: 20 }) }),
    output: s.object({ items: s.array(s.object({ recipient: s.string(), handle: s.string(), reachable: s.boolean() })) }),
    handler: (input: { account: string; recipients: string[] }, context: Context) => accounts(context).resolve(callerOf(context), input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.send", version: 1, effect: "consequential", authorization: ["imessage.send"], authority: "imessage.send", attributes: BY_CONVERSATION,
    description: `Sends a ${attachments ? "message with a text, attachments, or both" : "text message"} from the account: \`to\` one person, or several as a group, or into a \`conversation\` that is known, whoever is in it now. \`accepted\` means that Apple took it; \`imessage.message.delivered\` says when it arrived. The idempotency key names this one message: asked again with it, nothing is sent twice.${attachments ? " Attachments are files of this application that the caller may read, by the reference that an upload or an event gave for them." : ""} An answer that never came is reported as an unknown outcome and is not sent again.`,
    idempotency: { required: true },
    // Longer than the bridge takes for a text. For attachments as long as the host allows (core's `maxTimeoutMs`, by default 2 minutes).
    timeoutMs: attachments ? 30 * 60_000 : 90_000,
    input: s.object({ account: account(), to: s.optional(people(1)), conversation: s.optional(conversation()), ...(attachments ? { text: s.optional(TEXT()), attachments: s.optional(ATTACHMENTS()) } : { text: TEXT() }) }),
    output: sentSchema,
    integration: { effects: [{ type: "imessage.message", description: "People receive a message from the account" }], failures: [...FAILURES, UNKNOWN_CONVERSATION, NOT_A_MEMBER, ...(attachments ? [UPLOAD_FAILED] : [])].map((f) => ({ ...f })) },
    handler: (input: { account: string; to?: string[]; conversation?: string; text?: string; attachments?: AttachmentInput[] }, context: Context) => accounts(context).send(callerOf(context), input, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.accounts.verify(call)
  }),
  interaction<Target & { text?: string; attachments?: AttachmentInput[] }>("reply", {
    description: `Answers one message, so that everyone's devices show the two together. It is a message of its own, with a text${attachments ? ", attachments, or both" : ""}, and goes to whoever is in the conversation now.`,
    input: attachments ? { text: s.optional(TEXT()), attachments: s.optional(ATTACHMENTS()) } : { text: TEXT() }, timeoutMs: attachments ? 30 * 60_000 : 90_000,
    effect: { type: "imessage.message.reply", description: "People receive a message from the account, as an answer to another" }, refused: attachments ? [UPLOAD_FAILED] : []
  }),
  interaction<Target & { reaction: Reaction; emoji?: string; remove?: boolean }>("react", {
    description: "Reacts to a message, or with `remove` takes such a reaction of the account away. Apple's six, and any other `emoji` where everyone has a device that shows one: it is refused otherwise, and never replaced by another. Of a message with several parts, the first is reacted to.",
    input: { reaction: s.enum(REACTIONS), emoji: s.optional(s.string({ minLength: 1, maxLength: 40, description: "One emoji, with the reaction `emoji`" })), remove: s.optional(s.boolean()) },
    effect: { type: "imessage.message.reaction", description: "People see a reaction of the account to a message, or see it go" }, refused: [refused("REACTION_NOT_SUPPORTED", "Not everyone has a device that shows any emoji as a reaction. `recipients` in the details are those who do not"), MESSAGE_BUSY]
  }),
  interaction<Target & { text: string }>("edit", {
    description: "Changes what a message says that this account sent over AppPort, for 15 minutes and up to five times, as Apple allows. Only a text by itself. Everyone sees that it was edited, and may see what it said before; a device with a system older than iOS 16 or macOS 13 gets the new text as another message.",
    input: { text: TEXT() }, effect: { type: "imessage.message.edit", description: "A message that people received from the account says something else" }, refused: [...OWN_REFUSED, refused("EDITED_TOO_OFTEN", "Apple allows five edits of a message")]
  }),
  interaction<Target>("unsend", {
    description: "Takes a message back from everyone that this account sent over AppPort, within two minutes, as Apple allows. People may have read it by then, they see that something was taken back, and it stays on a device with a system older than iOS 16 or macOS 13. It is not the same as deleting a message from the account's own devices, which cannot be done here.",
    input: {}, effect: { type: "imessage.message.unsend", description: "A message from the account goes from people's devices" }, refused: OWN_REFUSED
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.status", version: 1, effect: "observation", authorization: ["imessage.send"], attributes: BY_ACCOUNT,
    description: "What became of a message, of something done to one, or of a change of a group, that the caller asked for, by the idempotency key it was asked with, for up to 30 days: for when that call could not tell. After `not_sent` it is safe to ask with a new key. Sends nothing.",
    input: s.object({ account: account(), idempotencyKey: s.string({ minLength: 1, maxLength: 255 }), capability: s.optional(s.enum(ACTS)) }), output: sendingSchema,
    handler: (input: { account: string; idempotencyKey: string; capability?: Act }, context: Context) => accounts(context).sending(callerOf(context), input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.delivery", version: 1, effect: "observation", authorization: ["imessage.messages.delivery"], attributes: BY_ACCOUNT,
    description: "What is known of the way of one message, or of a reaction or other act, that the account sent over AppPort: between the account and Apple, and then to each person, by what their own devices have said. There is no answer for a group as a whole. `unknown` means that nothing was heard, not that it did not arrive: nothing is concluded from silence, nor from a read receipt, and nothing is sent again. For 30 days.",
    input: s.object({ account: account(), message: messageId() }), output: deliverySchema,
    integration: { failures: [NOT_CONNECTED, NOT_OFFERED, NOT_KNOWN, { code: "imessage.NOT_OWN_MESSAGE", retry: "safe", effect: "none", description: "The account did not send this message over AppPort" } as const].map((f) => ({ ...f })) },
    handler: (input: { account: string; message: string }, context: Context) => accounts(context).delivery(callerOf(context), input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.read.receipts", version: 1, effect: "observation", authorization: ["imessage.messages.read.receipts"], attributes: BY_ACCOUNT,
    description: "Who has said that they read one message, each for themselves, and for a message from someone else whether the account has. `unknown` is not unread: people decide whether their devices say so. Asking tells nobody anything. For 30 days.",
    input: s.object({ account: account(), message: messageId() }), output: readReceiptsSchema,
    integration: { failures: [NOT_CONNECTED, NOT_OFFERED, NOT_KNOWN].map((f) => ({ ...f })) },
    handler: (input: { account: string; message: string }, context: Context) => accounts(context).readReceipts(callerOf(context), input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.read.mark", version: 1, effect: "consequential", authorization: ["imessage.messages.read.mark"], authority: "imessage.messages.read.mark", attributes: BY_CONVERSATION,
    description: `Tells the sender of one message, and the account's own other devices, that the account has read it. Only ever by this call: receiving a message or asking for one says nothing to anyone. It is one message, not all before it, and whatever is set in Messages about read receipts is not looked at. \`dispatched\` means that it went out; nothing says whether the sender was shown it. ${OVER}`,
    idempotency: { required: true }, timeoutMs: 40_000, unverifiable: "Nobody says whether a read receipt arrived or was shown",
    input: s.object({ account: account(), conversation: conversation(), message: messageId() }), output: markedSchema,
    integration: { effects: [{ type: "imessage.receipt.read", description: "The sender of a message sees that the account has read it" }], failures: [...FAILURES, ...TARGET_REFUSED, refused("OWN_MESSAGE", "The account sent this message itself")].map((f) => ({ ...f })) },
    handler: (input: Target, context: Context) => accounts(context).markRead(callerOf(context), input, context.effect)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.presence.typing", version: 1, effect: "observation", authorization: ["imessage.presence.typing"], attributes: BY_ACCOUNT,
    description: "Who is typing to the account now, and who has started or stopped since `cursor`. Answers at once without one; with one it waits up to `waitMs` for a change. Nothing of it is kept: what passed while nobody asked, or while the account was not connected, is not told later. Someone counts as typing for a limited time, and not after the connection is lost.",
    input: s.object({ account: account(), cursor: s.optional(s.string({ maxLength: 100 })), waitMs: s.optional(s.integer({ minimum: 0, maximum: 25_000 })) }), output: typingSchema,
    integration: { failures: [NOT_OFFERED].map((f) => ({ ...f })) },
    handler: (input: { account: string; cursor?: string; waitMs?: number }, context: Context) => accounts(context).typing(callerOf(context), input)
  }),
  typing("start"),
  typing("stop"),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.conversations.list", version: 1, effect: "observation", authorization: ["imessage.conversations.read"], attributes: BY_ACCOUNT,
    description: "The conversations that the account's device has seen, the last heard of first. Apple has no list of them to give, so one that was silent since `since` is not here. Kept until nothing is heard of one for a year.",
    input: s.object({ account: account(), kind: s.optional(s.enum(["direct", "group"] as const)), ...page }),
    output: s.object({ items: s.array(conversationDetailSchema), cursor: s.optional(s.string({ description: "There are more: pass it back" })), ...observed }),
    handler: (input: { account: string; kind?: "direct" | "group"; cursor?: string; limit?: number }, context: Context) => accounts(context).conversations(callerOf(context), input.account).list(input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.conversations.get", version: 1, effect: "observation", authorization: ["imessage.conversations.read"], attributes: BY_CONVERSATION,
    description: "What is known of a conversation: its kind, its name, how many are in it, and whether the account still is.",
    input: s.object({ account: account(), conversation: conversation() }), output: conversationDetailSchema,
    integration: { failures: [{ ...UNKNOWN_CONVERSATION }] },
    handler: (input: { account: string; conversation: string }, context: Context) => accounts(context).conversations(callerOf(context), input.account).get(input.conversation)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.conversations.participants", version: 1, effect: "observation", authorization: ["imessage.participants.read"], attributes: BY_CONVERSATION,
    description: "Who is in a conversation besides the account, each by the address they are in it with, as far as the account's device has been told.",
    input: s.object({ account: account(), conversation: conversation() }), output: s.object({ conversation: s.string(), items: s.array(participantSchema), member: s.boolean("Whether the account is still in it. If not, this is who was there when it went") }),
    integration: { failures: [{ ...UNKNOWN_CONVERSATION }] },
    handler: (input: { account: string; conversation: string }, context: Context) => accounts(context).conversations(callerOf(context), input.account).participants(input.conversation)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.participants.get", version: 1, effect: "observation", authorization: ["imessage.conversations.read", "imessage.participants.read"], attributes: BY_ACCOUNT,
    description: "The conversations that someone is in with the account, by their phone number or email address. Someone who uses both is two participants: Apple does not say that they are one person.",
    input: s.object({ account: account(), participant: s.string({ minLength: 1, maxLength: 254, description: "A phone number with its country code, an email address, or a participant's `handle`" }), ...page }),
    output: s.object({ participant: participantSchema, conversations: s.array(conversationDetailSchema), cursor: s.optional(s.string()), ...observed }),
    integration: { failures: [{ ...UNKNOWN_CONVERSATION }] },
    handler: (input: { account: string; participant: string; cursor?: string; limit?: number }, context: Context) => accounts(context).conversations(callerOf(context), input.account).participant(input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.groups.create", version: 1, effect: "consequential", authorization: ["imessage.groups.create", "imessage.send"], authority: "imessage.groups.create", attributes: BY_ACCOUNT,
    description: "Begins a new group of the account and at least two others, by sending it its first message: with Apple there is no group before that. It is a new one also if the same people have one already. `accepted` means that Apple took the message. The idempotency key names this one group: asked again with it, there is no second one.",
    idempotency: { required: true }, timeoutMs: 90_000,
    input: s.object({ account: account(), participants: people(2), name: s.optional(s.string({ minLength: 1, maxLength: 200 })), text: TEXT() }), output: sentSchema,
    integration: { effects: [{ type: "imessage.group", description: "People are in a new group, and receive its first message from the account" }], failures: FAILURES.map((f) => ({ ...f })) },
    handler: (input: { account: string; participants: string[]; name?: string; text: string }, context: Context) => accounts(context).create(callerOf(context), input, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.accounts.verify(call)
  }),
  membership("add"),
  membership("remove"),
  ...(attachments ? [
    providerCapability<ImessageRuntime, any, any>({
      name: "imessage.attachments.get", version: 1, effect: "observation", authorization: ["imessage.receive"], attributes: BY_ACCOUNT,
      description: "What is known of an attachment that arrived: its message, name, type and size, whether its content is stored, and the reference to it. Known for 30 days.",
      input: s.object({ account: account(), id: attachmentId() }), output: attachmentSchema,
      handler: (input: { account: string; id: string }, context: Context) => accounts(context).attachment(callerOf(context), input)
    }),
    providerCapability<ImessageRuntime, any, any>({
      name: "imessage.attachments.download", version: 1, effect: "observation", authorization: ["imessage.receive"], attributes: BY_ACCOUNT,
      description: "Attachments are stored without being asked for. This tries again for one that failed, and waits up to `waitMs` for one that is not here yet. Answers with the reference, or with how far it is; `imessage.attachment.received` says when it is stored. Asked again, nothing is stored twice.",
      input: s.object({ account: account(), id: attachmentId(), waitMs: s.optional(s.integer({ minimum: 0, maximum: 25_000 })) }), output: attachmentSchema,
      handler: (input: { account: string; id: string; waitMs?: number }, context: Context) => accounts(context).download(callerOf(context), input)
    })
  ] : []),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.events.read", version: 1, effect: "observation", authorization: ["imessage.consume"],
    description: "The next events, waiting up to `waitMs` for one. Passing the last cursor back confirms that everything up to it is stored, which releases it. For the application's own consumer, not for people or agents.",
    input: s.object({ cursor: s.optional(s.string({ maxLength: 100 })), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })), waitMs: s.optional(s.integer({ minimum: 0, maximum: 25_000 })) }),
    output: s.object({ events: s.array(eventSchemaFor(attachments ? [...EVENT_TYPES, ...ATTACHMENT_EVENT_TYPES] : EVENT_TYPES)), cursor: s.string() }),
    handler: (input: any, context: Context) => accounts(context).readEvents(callerOf(context), input)
  })
];
export const IMESSAGE_CAPABILITIES = capabilities(false);

const define = <C extends AttachmentConfiguration>(configuration: Schema<C>, attachments?: Omit<AttachmentOptions, "limits">): ProviderDefinition<C, ImessageRuntime> => defineProvider<C, ImessageRuntime>({
  id: "imessage",
  version: IMESSAGE_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: `iMessage: send messages${attachments ? " with attachments" : ""}, react to them, answer, edit and take back, read conversations and manage groups, and receive messages, what is done to them, receipts and changes of groups as durable events. See who has a message, who read it and who types, and say so for the account.`,
  display: { name: "iMessage", category: "messaging", docs: "https://github.com/rkendel1/appport-services/tree/main/providers/imessage" },
  configuration,
  capabilities: attachments ? capabilities(true) : IMESSAGE_CAPABILITIES,
  async start(context) {
    const started = new Accounts(context.config.accounts, context.log, attachments && { ...attachments, limits: context.config.attachments ?? {} }, context.config.typingSeconds);
    started.start();
    return { runtime: { accounts: started }, health: () => started.health(), close: async () => started.close() };
  }
});

/** Text only. */
export const imessage = define<ImessageConfiguration>(imessageConfiguration);

export interface ImessageOptions {
  /** Where attachments are kept, and where the ones to send come from. */
  readonly storage: AttachmentStorage;
  /** How long to wait before each further attempt to fetch and store one. Default 5 s, 30 s, 2 min, 10 min. */
  readonly retryMs?: readonly number[];
}
/** With attachments. */
export const imessageProvider = (options: ImessageOptions): ProviderDefinition<AttachmentConfiguration, ImessageRuntime> => define(attachmentConfiguration, options);

export default imessage;
