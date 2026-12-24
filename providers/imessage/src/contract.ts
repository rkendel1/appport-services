/** What an application is told of iMessage. Nothing here names the bridge or how Apple is reached. */
import { createHash } from "node:crypto";
import { AppPortError } from "@appport/protocol";
import { s, type Infer } from "@appport/schema";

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

export const messageSchema = s.object({
  id: s.string({ description: "Apple's id of the message, the same for everyone in the conversation" }),
  conversation: conversationSchema,
  sender: s.string(),
  recipients: s.array(s.string()),
  at: at(),
  text: s.string(),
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

const receiptSchema = s.object({ message: s.string({ description: "The id of the message, as `imessage.messages.send` returned it" }), by: s.string() });
const noticeSchema = s.object({ message: s.string(), sender: s.string() });

/** The events, by name, with what each carries in `data`. */
export const EVENT_DATA = {
  "message.received": { data: messageSchema, description: "Someone sent the account a message" },
  "message.sent": { data: messageSchema, description: "The account's owner sent a message from another of their devices" },
  "message.delivered": { data: receiptSchema, description: "A message the account sent reached a recipient's device" },
  "message.read": { data: receiptSchema, description: "A recipient read a message the account sent. Only from people who send read receipts" },
  "message.unsupported": { data: s.object({ message: s.string(), sender: s.string(), what: s.enum(["reaction", "edit", "unsend", "group"] as const) }), description: "Something arrived that this version recognises and does not carry" },
  "message.unreadable": { data: noticeSchema, description: "A message arrived that this device could not decrypt. Its content is lost here; other devices of the account may have it" }
} as const;
/** The ones of an application that takes the content of attachments. The message itself does not wait for them. */
export const ATTACHMENT_EVENT_DATA = {
  "attachment.received": { data: attachmentSchema, description: "An attachment is in the application's storage: `file` refers to it" },
  "attachment.failed": { data: attachmentSchema, description: "An attachment was given up after several attempts, or is one that this host does not take. Its message is not affected" }
} as const;
const ALL_EVENT_DATA = { ...EVENT_DATA, ...ATTACHMENT_EVENT_DATA };
export type EventType = keyof typeof ALL_EVENT_DATA;
export const EVENT_TYPES = Object.keys(EVENT_DATA) as Array<keyof typeof EVENT_DATA>;
export const ATTACHMENT_EVENT_TYPES = Object.keys(ATTACHMENT_EVENT_DATA) as Array<keyof typeof ATTACHMENT_EVENT_DATA>;
export const describeEvent = (type: EventType) => ALL_EVENT_DATA[type].description;

const envelope = {
  id: s.string({ description: "Stable: a repeated delivery has the same id" }),
  provider: s.literal("imessage"),
  account: s.string(),
  tenant: s.optional(s.string()),
  at: at()
};
/** The payload schema of one event type. */
export const eventSchemaOf = <T extends EventType>(type: T) => s.object({ ...envelope, type: s.literal(type), data: ALL_EVENT_DATA[type].data });
export const eventSchemaFor = (types: readonly EventType[]) => s.object({ ...envelope, type: s.enum(types as [EventType, ...EventType[]]), data: s.record(s.unknown()) });
export const eventSchema = eventSchemaFor(EVENT_TYPES);

export interface ImessageEvent {
  readonly id: string;
  readonly type: EventType;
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
  waitingEvents: s.integer()
});

export const sentSchema = s.object({
  id: s.string(),
  account: s.string(),
  conversation: conversationSchema,
  at: at(),
  status: s.literal("accepted")
});

export const sendingSchema = s.object({
  id: s.string({ description: "The message's id: `imessage.message.delivered` and `imessage.message.read` name it" }),
  /** `not_sent`: nothing went out, so it may be sent with a new key. `unconfirmed`: it was handed to Apple, which did not answer. */
  status: s.enum(["sending", "not_sent", "accepted", "rejected", "unconfirmed"] as const)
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

export function conversationOf(self: string, people: readonly string[], group?: string | null, name?: string | null): Message["conversation"] {
  const participants = [...new Set(people)].filter((p) => p !== self).sort();
  if (participants.length < 2) return { id: participants[0] ?? self, kind: "direct", participants };
  return { id: group ? `group:${group}` : `people:${digest(participants.join(","))}`, kind: "group", participants, ...(name ? { name } : {}) };
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** The message id one act will have, whatever becomes of it: work it out before asking, to look for it afterwards. */
export function messageId(call: { readonly principalId: string; readonly idempotencyKey: string; readonly account: string }): string {
  const h = createHash("sha256").update(JSON.stringify(["imessage", call.principalId, call.account, call.idempotencyKey])).digest("hex").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
