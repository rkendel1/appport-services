/** What an application is told of iMessage. Nothing here names the bridge or how Apple is reached. */
import { createHash } from "node:crypto";
import { AppPortError } from "@appport/protocol";
import { s, type Infer, type Schema } from "@appport/schema";

const handle = (description: string) => s.string({ minLength: 1, maxLength: 254, description });
const at = () => s.string({ description: "ISO 8601" });
export const iso = (ms: number | null | undefined) => new Date(ms ?? Date.now()).toISOString();
/** The field, if there is a value for it. */
export const some = <K extends string, T>(key: K, value: T | null | undefined) => (value === null || value === undefined ? {} : { [key]: value }) as { [P in K]?: T };

export const conversationSchema = s.object({
  id: s.string({ description: "Stable for the account: the other person's handle, or the group's own id" }),
  kind: s.enum(["direct", "group"] as const),
  /** Everyone but the account itself. */
  participants: s.array(s.string()),
  name: s.optional(s.string())
});

/** The largest group, the account included. */
export const MAX_PEOPLE = 32;
export const digits = /^\+?\d+$/;

/** Apple's own: its id of the conversation, and how often who is in it has changed, as far as is known here. */
const appleDetails = () => s.object({ groupId: s.optional(s.string()), version: s.optional(s.integer()) });

/** A conversation by itself, as `imessage.conversations.*` answer. Who is in it is asked for separately. */
export const conversationDetailSchema = s.object({
  id: s.string({ description: "Stable for the account: the other person's handle, or the group's own id. `imessage.messages.send` takes it" }),
  kind: s.enum(["direct", "group"] as const),
  name: s.optional(s.string({ description: "As someone in the group named it" })),
  participantCount: s.integer({ description: "Without the account itself" }),
  member: s.boolean("Whether the account is still in it. If not, it cannot write to it"),
  photo: s.boolean("Whether someone gave the group a picture"),
  firstSeenAt: at(),
  lastMessageAt: s.optional(at()),
  details: appleDetails()
});
export type Conversation = Infer<typeof conversationDetailSchema>;

export const participantSchema = s.object({
  handle: s.string({ description: "`tel:` or `mailto:` and the address; anything else as Apple gave it" }),
  address: s.string(),
  /** `other`: neither a phone number nor an email address, so it cannot be written to by one. */
  kind: s.enum(["phone", "email", "other"] as const)
});
export type Participant = Infer<typeof participantSchema>;

/** Apple's reactions. A `sticker` is told of, and not sent from here. */
export const REACTIONS = ["love", "like", "dislike", "laugh", "emphasize", "question", "emoji"] as const;
export type Reaction = (typeof REACTIONS)[number];
/** What an account may do besides sending and receiving, by the last part of its permission. Each depends on what runs the account. */
export const INTERACTIONS = ["react", "reply", "edit", "unsend", "delivery", "read.receipts", "read.mark", "typing", "typing.send"] as const;
export type Interaction = (typeof INTERACTIONS)[number];

/** There is no list of an account's conversations to be had from Apple: only what its device has seen since then. */
export const observed = { coverage: s.literal("observed"), since: s.string({ description: "ISO 8601. What there was before, and was silent since, is not known here" }) };

export const messageSchema = s.object({
  id: s.string({ description: "Apple's id of the message, the same for everyone in the conversation" }),
  conversation: conversationSchema,
  sender: s.string(),
  recipients: s.array(s.string()),
  at: at(),
  text: s.string(),
  unsentAt: s.optional(s.string({ description: "ISO 8601. Its sender has taken it back, or a part of it, before it was handed over. What was taken back is not in here" })),
  subject: s.optional(s.string()),
  replyTo: s.optional(s.string({ description: "The id of the message it answers" })),
  link: s.optional(s.object({ url: s.string(), title: s.optional(s.string()), summary: s.optional(s.string()), siteName: s.optional(s.string()) })),
  effect: s.optional(s.string({ description: "Apple's name for the effect it was sent with" })),
  attachments: s.array(s.object({ id: s.optional(s.string({ description: "What the attachment capabilities and events call it. Absent where this application does not take the content of attachments" })), name: s.string(), mimeType: s.optional(s.string()), size: s.optional(s.integer()) }))
});
export type Message = Infer<typeof messageSchema>;

export const attachmentSchema = s.object({
  id: s.string(),
  message: s.string({ description: "The id of the message it came with" }),
  conversation: conversationSchema,
  sender: s.string(),
  at: at(),
  name: s.string({ description: "As the sender named it, without any directory" }),
  mimeType: s.optional(s.string({ description: "What the sender says it is" })),
  size: s.optional(s.integer()),
  sha256: s.optional(s.string()),
  status: s.enum(["waiting", "transferring", "stored", "failed"] as const),
  file: s.optional(s.blob()),
  failure: s.optional(s.object({ reason: s.string(), retryable: s.boolean("Whether `imessage.attachments.download` may help") })),
  /** Apple's own, as the sender's device gave them. */
  details: s.object({ uti: s.optional(s.string()), width: s.optional(s.integer()), height: s.optional(s.integer()), voice: s.boolean("Recorded in Messages as an audio message"), sticker: s.boolean() })
});
export type Attachment = Infer<typeof attachmentSchema>;

const receipt = {
  message: s.string({ description: "The id of the message, as `imessage.messages.send` or `imessage.messages.reply` returned it. A device may confirm a reaction too" }),
  by: s.string({ description: "The address that says so. It speaks for nobody else in the conversation, and nothing says which other addresses are the same person's" }),
  conversation: s.optional(conversationSchema)
};
/** Of something done to a message: which one, by whom. When it was done is the event's own `at`. */
const target = {
  id: s.string({ description: "Apple's id of what was done, not of a message" }),
  message: s.string({ description: "The id of the message, as the event that brought it or `imessage.messages.send` named it. That one may be unknown to the application, or come later" }),
  conversation: s.optional(conversationSchema),
  sender: s.string({ description: "Who did it" }),
  sentAt: s.optional(s.string({ description: "ISO 8601. When the message itself was sent, if it is known here. This does not change it" })),
  part: s.optional(s.string({ description: "For a message known to have several parts, the one that is meant: `text`, or an attachment's id" }))
};
const noticeSchema = s.object({ message: s.string(), sender: s.string() });

const about = {
  conversation: conversationSchema,
  member: s.boolean("Whether the account is in it now"),
  /** `message`: a message said so. `change`: someone changed the group. `request`: this account did, over AppPort. */
  source: s.enum(["message", "change", "request"] as const),
  by: s.string({ description: "Whose message or change it was" }),
  details: appleDetails()
};

/** The events, by name, with what each carries in `data`. */
export const EVENT_DATA = {
  "message.received": { data: messageSchema, description: "Someone sent the account a message" },
  "message.sent": { data: messageSchema, description: "The account's owner sent a message from another of their devices" },
  "message.delivered": { data: s.object(receipt), description: "A message the account sent reached a device of one recipient. Told once for each of them" },
  "message.read": { data: s.object({ ...receipt, own: s.boolean("`true`: the account's owner read what someone sent, on another of their devices. No recipient did") }), description: "One recipient read a message the account sent. Only from people who send read receipts, so its absence says nothing" },
  "message.reaction": { data: s.object({ ...target, reaction: s.enum([...REACTIONS, "sticker"] as const), emoji: s.optional(s.string()), added: s.boolean("`false`: the reaction was taken away") }), description: "Someone in the conversation reacted to a message, or took a reaction away: also the account's owner, on another of their devices" },
  "message.edited": { data: s.object({ ...target, text: s.optional(s.string({ description: "What it says now, or that part of it. Absent if the new text came in a form that cannot be read here" })) }), description: "The sender of a message changed what it says. It is the same message, with the same id" },
  "message.unsent": { data: s.object({ ...target, whole: s.optional(s.boolean("Whether nothing is left of the message. Absent if the message is not known here")) }), description: "The sender of a message took it back, or a part of it. What it said is not to be shown any more" },
  "message.unsupported": { data: s.object({ message: s.string(), sender: s.string(), what: s.enum(["reaction", "edit", "unsend", "group"] as const) }), description: "Something arrived that this version recognises and does not carry. `reaction`, `edit`, `unsend`: it does not count, because it is not from someone in the conversation, or not from the message's own sender, or the message had been taken back. `group`: a change of a group that does not count, because it is older than what is known or its sender is not in the group" },
  "message.unreadable": { data: noticeSchema, description: "A message arrived that this device could not decrypt. Its content is lost here; other devices of the account may have it" },
  "conversation.discovered": { data: s.object(about), description: "A conversation was seen for the first time here. It may be older. With the source `request` the account began it, and a group did not exist before" },
  "conversation.updated": { data: s.object({ ...about, changed: s.array(s.enum(["name", "photo"] as const)), previousName: s.optional(s.string()) }), description: "A group has another name or picture" },
  "conversation.members.changed": { data: s.object({ ...about, added: s.array(s.string()), removed: s.array(s.string()) }), description: "People were added to a group or removed from it, or left. The account itself is named too, if it was" },
  "participant.discovered": { data: s.object({ ...about, participant: participantSchema }), description: "Someone was seen for the first time in any of the account's conversations" }
} as const;
/** The ones of an application that takes the content of attachments. The message itself does not wait for them. */
export const ATTACHMENT_EVENT_DATA = {
  "attachment.received": { data: attachmentSchema, description: "An attachment is in the application's storage: `file` refers to it" },
  "attachment.failed": { data: attachmentSchema, description: "An attachment was given up after several attempts, or is one that this host does not take. Its message is not affected" }
} as const;
const DURABLE_EVENT_DATA = { ...EVENT_DATA, ...ATTACHMENT_EVENT_DATA };
export type EventType = keyof typeof DURABLE_EVENT_DATA;
export const EVENT_TYPES = Object.keys(EVENT_DATA) as Array<keyof typeof EVENT_DATA>;
export const ATTACHMENT_EVENT_TYPES = Object.keys(ATTACHMENT_EVENT_DATA) as Array<keyof typeof ATTACHMENT_EVENT_DATA>;

const envelope = {
  id: s.string({ description: "Stable: a repeated delivery has the same id" }),
  provider: s.literal("imessage"),
  account: s.string(),
  tenant: s.optional(s.string()),
  at: at()
};
/** The payload schema of one event type. */
export const eventSchemaOf = <T extends EventType | PresenceEventType>(type: T) => s.object({ ...envelope, type: s.literal(type), data: { ...DURABLE_EVENT_DATA, ...PRESENCE_EVENT_DATA }[type].data });
export const describeEvent = (type: EventType | PresenceEventType) => ({ ...DURABLE_EVENT_DATA, ...PRESENCE_EVENT_DATA })[type].description;
export const eventSchemaFor = (types: readonly EventType[]) => s.object({ ...envelope, type: s.enum(types as [EventType, ...EventType[]]), data: s.record(s.unknown()) });
export const eventSchema = eventSchemaFor(EVENT_TYPES);

export interface ImessageEvent {
  readonly id: string;
  readonly type: EventType | PresenceEventType;
  readonly provider: "imessage";
  readonly account: string;
  readonly tenant?: string;
  readonly at: string;
  readonly data: Record<string, unknown>;
}

export const accountSchema = s.object({
  account: s.string({ description: "What the other capabilities call it" }),
  handle: s.nullable(s.string({ description: "The address messages come from" })),
  /** `registration_needed`: Apple wants the device registered again, which its operator does. */
  state: s.enum(["connected", "disconnected", "registration_needed"] as const),
  registrationExpiresAt: s.optional(at()),
  waitingEvents: s.integer(),
  /**
   * What else can be done with this account, by the last part of the permission that it takes: `react` for
   * `imessage.messages.react`, `typing.send` for `imessage.presence.typing.send`. `unavailable`: what runs the account
   * does not offer it, and trying again does not help. `disconnected`: not at the moment. What iMessage or this
   * provider does not support at all is not among the capabilities.
   */
  interactions: s.object(Object.fromEntries(INTERACTIONS.map((what) => [what, s.enum(["available", "unavailable", "disconnected"] as const)])) as Record<Interaction, Schema<"available" | "unavailable" | "disconnected">>)
});

export const sentSchema = s.object({
  id: s.string(),
  account: s.string(),
  conversation: conversationSchema,
  at: at(),
  status: s.literal("accepted")
});

export const changedSchema = s.object({
  id: s.string({ description: "Of this change. `imessage.messages.status` tells what became of it" }),
  account: s.string(),
  conversation: conversationSchema,
  added: s.array(s.string()),
  removed: s.array(s.string()),
  at: at(),
  /** Apple took the change to deliver it to everyone's devices. Nothing says that each of them has followed it. */
  status: s.literal("accepted")
});

/** Of a reaction, a reply, an edit, or taking a message back. */
export const actedSchema = s.object({
  id: s.string({ description: "Of a reply the new message's, otherwise of this act. `imessage.messages.status` tells what became of it" }),
  account: s.string(),
  conversation: conversationSchema,
  message: s.string({ description: "The id of the message that it was about" }),
  at: at(),
  /** Apple took it to deliver it to everyone's devices. Nothing says that each of them shows it. */
  status: s.literal("accepted")
});

export const sendingSchema = s.object({
  id: s.string({ description: "The message's id: `imessage.message.delivered` and `imessage.message.read` name it" }),
  /** `not_sent`: nothing went out, so it may be sent with a new key. `unconfirmed`: it was handed to Apple, which did not answer. */
  status: s.enum(["sending", "not_sent", "accepted", "rejected", "unconfirmed"] as const)
});

/** What was heard of one address, and when. `at` is Apple's time of it, absent if it gave none; `observedAt` is when it was heard here. */
const heard = { at: s.optional(at()), observedAt: s.optional(at()) };
const person = {
  participant: s.string(),
  addressed: s.optional(s.boolean("Whether the message went to this address. If not, someone's device answered from another one, and nothing says whose it is. Absent for what the account's owner sent from another device: nothing here says to whom"))
};

/** What became of a message, person by person. There is no word for all of them: a group is many people. */
export const deliverySchema = s.object({
  account: s.string(),
  message: s.string(),
  conversation: conversationSchema,
  /** Between the account and Apple. `sending`: not handed to Apple yet. `unconfirmed`: handed over, and Apple has not answered. */
  sending: s.object({
    status: s.enum(["sending", "unconfirmed", "accepted", "rejected"] as const),
    at: s.optional(s.string({ description: "ISO 8601. When it was handed to Apple" })),
    /** Who said so: Apple, or a recipient's device that has the message, so that Apple must have taken it. */
    source: s.optional(s.enum(["apple", "device"] as const))
  }),
  /** Between Apple and each person, by the word of their own devices alone. */
  participants: s.array(s.object({
    ...person,
    /** `unknown`: no device of theirs has said anything. That is not a failure, and no reason to send it again. `failed`: one said that it could not take it, and none that it has it. */
    state: s.enum(["unknown", "delivered", "failed"] as const),
    ...heard,
    code: s.optional(s.integer({ description: "Of a failure: the number that came with it" }))
  })),
  observedAt: s.string({ description: "ISO 8601. When this was looked at. It is what is known here, which may be less than what is so" })
});

const reading = { state: s.enum(["unknown", "read"] as const), ...heard };
export const readReceiptsSchema = s.object({
  account: s.string(),
  message: s.string(),
  conversation: s.optional(conversationSchema),
  /** For what the account sent, who has read it. `unknown` is not unread: people need not send read receipts. */
  participants: s.array(s.object({ ...person, ...reading })),
  /** For what others sent, whether the account has. `here`: over AppPort. Apple's own apps are not known to tell this device what was read on them. */
  own: s.optional(s.object({ ...reading, here: s.optional(s.boolean()) })),
  observedAt: at()
});

export const markedSchema = s.object({
  account: s.string(),
  conversation: s.string(),
  message: s.string(),
  at: at(),
  /** It was written to the connection to Apple. If Apple answers at all, the answer does not say what it is to; and nothing says whether the sender was shown it. */
  status: s.literal("dispatched")
});
export const typingSentSchema = s.object({
  account: s.string(),
  conversation: s.string(),
  typing: s.boolean(),
  at: at(),
  /** `accepted`: Apple took it. `dispatched`: it went out, and Apple did not answer in time. Nothing says whether anyone was shown it. */
  status: s.enum(["dispatched", "accepted"] as const)
});

const typist = { conversation: conversationSchema, participant: s.string({ description: "The address they type from" }) };
export const PRESENCE_EVENT_DATA = {
  "presence.typing.started": { data: s.object({ ...typist, expiresAt: s.string({ description: "ISO 8601. If nothing else is heard until then, they count as stopped" }) }), description: "Someone types to the account. It is so now, or not at all: this is not kept for later" },
  "presence.typing.stopped": { data: s.object({ ...typist, reason: s.enum(["stopped", "expired", "disconnected"] as const) }), description: "Someone does not type any more, as far as is known. `stopped`: their device said so. `expired`: nothing more was heard. `disconnected`: the account is not connected, so nobody knows. A message from them says nothing of it: Apple does not" }
} as const;
export type PresenceEventType = keyof typeof PRESENCE_EVENT_DATA;
export const PRESENCE_EVENT_TYPES = Object.keys(PRESENCE_EVENT_DATA) as PresenceEventType[];
export const typingSchema = s.object({
  /** Whether anything would be heard now. If not, an empty list says nothing. */
  observing: s.boolean(),
  typing: s.array(s.object({ ...typist, since: at(), expiresAt: at() })),
  events: s.array(s.object({ ...envelope, type: s.enum(PRESENCE_EVENT_TYPES as [PresenceEventType, ...PresenceEventType[]]), data: s.record(s.unknown()) })),
  cursor: s.string()
});

export const recipient = () => handle("A phone number with its country code (+15551234567) or an email address; `tel:` and `mailto:` are accepted too");

/** `tel:+15551234567` or `mailto:name@example.com`. */
export function toHandle(value: string): string {
  const bare = value.trim().replace(/^(tel|mailto):/i, "");
  if (/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(bare)) return `mailto:${bare.toLowerCase()}`;
  const digits = bare.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{6,14}$/.test(digits)) return `tel:${digits}`;
  throw new AppPortError("INVALID_INPUT", `"${value.slice(0, 80)}" is neither a phone number with its country code nor an email address`);
}

/** `direct`: a group stays one also when only one other person is left in it. */
export function conversationOf(self: string, people: readonly string[], group?: string | null, name?: string | null, direct?: boolean): Message["conversation"] {
  const participants = [...new Set(people)].filter((p) => p !== self).sort();
  if (direct ?? participants.length < 2) return { id: participants[0] ?? self, kind: "direct", participants };
  // The bridge has an id for every group. Only what an earlier version of it kept may lack one.
  return { id: `group:${group ?? "unknown"}`, kind: "group", participants, ...(name ? { name } : {}) };
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** The capabilities that send something, each with keys of its own. */
export const ACTS = ["imessage.messages.send", "imessage.groups.create", "imessage.groups.participants.add", "imessage.groups.participants.remove", "imessage.messages.react", "imessage.messages.reply", "imessage.messages.edit", "imessage.messages.unsend"] as const;
export type Act = (typeof ACTS)[number];

/** The id one act will have, whatever becomes of it: work it out before asking, to look for it afterwards. */
export function messageId(call: { readonly principalId: string; readonly idempotencyKey: string; readonly account: string; /** Default `imessage.messages.send` */ readonly capability?: Act | undefined }): string {
  const { capability = ACTS[0] } = call;
  const h = createHash("sha256").update(JSON.stringify(["imessage", call.principalId, call.account, call.idempotencyKey, ...(capability === ACTS[0] ? [] : [capability])])).digest("hex").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
