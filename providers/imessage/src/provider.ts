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
import { Accounts, type AttachmentOptions, type Caller } from "./accounts.js";
import type { AttachmentInput, AttachmentStorage } from "./attachments.js";
import { accountSchema, attachmentSchema, ATTACHMENT_EVENT_TYPES, EVENT_TYPES, eventSchemaFor, recipient, sendingSchema, sentSchema } from "./contract.js";

export const IMESSAGE_PROVIDER_VERSION = "0.1.0";

export interface ImessageRuntime { readonly accounts: Accounts }

/** By the name applications use. */
const configured = {
  accounts: s.record(s.object({
    socket: s.string({ minLength: 1, description: "The path of the bridge's local socket" }),
    tenant: s.optional(s.string({ minLength: 1, description: "The one tenant that may use the account. Without it, only callers that work in no tenant" }))
  }))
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
/** AppPort Services tells its policy which account is asked for, so it can grant one and not another. */
const BY_ACCOUNT = { authorizationInputs: ["account"] };

/** What each refusal means, in the contract's own terms, so a client need not know this provider to know whether to try again. */
const FAILURES = [
  { code: "imessage.UNAVAILABLE", retry: "safe", effect: "none", description: "The account is not connected now; nothing was sent" },
  { code: "imessage.NOT_REACHABLE", retry: "safe", effect: "none", description: "A recipient cannot receive iMessage; nothing was sent to anyone" },
  { code: "imessage.NOT_SENT", retry: "safe", effect: "none", description: "The message could not be prepared for a recipient's device; nothing was sent" },
  { code: "imessage.REJECTED", retry: "safe", effect: "none", description: "Apple refused the message" }
] as const;
const UPLOAD_FAILED = { code: "imessage.UPLOAD_FAILED", retry: "safe", effect: "none", description: "An attachment could not be handed to Apple; nothing was sent" } as const;

const TEXT = () => s.string({ minLength: 1, maxLength: 20_000 });
const ATTACHMENTS = () => s.array(s.object({
  /** A file of the application that the caller may read, by the reference that an upload or an event gave for it. */
  file: s.blob(),
  name: s.optional(s.string({ minLength: 1, maxLength: 200, description: "Instead of the file's own" }))
}), { minItems: 1, maxItems: 10 });

const capabilities = (attachments: boolean) => [
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.accounts.list", version: 1, effect: "observation", authorization: ["imessage.read"],
    description: "The iMessage accounts the caller may use, and whether each is connected.",
    input: s.object({}), output: s.object({ items: s.array(accountSchema) }),
    handler: (_input: unknown, context: Context) => accounts(context).list(callerOf(context))
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.recipients.resolve", version: 1, effect: "observation", authorization: ["imessage.read"], attributes: BY_ACCOUNT,
    description: "Whether people can receive iMessage, by phone number or email address. Asks Apple; sends nothing to them.",
    input: s.object({ account: account(), recipients: s.array(recipient(), { minItems: 1, maxItems: 20 }) }),
    output: s.object({ items: s.array(s.object({ recipient: s.string(), handle: s.string(), reachable: s.boolean() })) }),
    handler: (input: { account: string; recipients: string[] }, context: Context) => accounts(context).resolve(callerOf(context), input)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.send", version: 1, effect: "consequential", authorization: ["imessage.send"], authority: "imessage.send", attributes: BY_ACCOUNT,
    description: `Sends a ${attachments ? "message with a text, attachments, or both" : "text message"} from the account to one person, or to several as a group. \`accepted\` means that Apple took it; \`imessage.message.delivered\` says when it arrived. The idempotency key names this one message: asked again with it, nothing is sent twice.${attachments ? " Attachments are files of this application that the caller may read, by the reference that an upload or an event gave for them." : ""} An answer that never came is reported as an unknown outcome and is not sent again.`,
    idempotency: { required: true },
    // Longer than the bridge takes for a text. For attachments as long as the host allows (core's `maxTimeoutMs`, by default 2 minutes).
    timeoutMs: attachments ? 30 * 60_000 : 90_000,
    input: s.object({ account: account(), to: s.array(recipient(), { minItems: 1, maxItems: 31 }), ...(attachments ? { text: s.optional(TEXT()), attachments: s.optional(ATTACHMENTS()) } : { text: TEXT() }) }),
    output: sentSchema,
    integration: { effects: [{ type: "imessage.message", description: "People receive a message from the account" }], failures: [...FAILURES, ...(attachments ? [UPLOAD_FAILED] : [])].map((f) => ({ ...f })) },
    handler: (input: { account: string; to: string[]; text?: string; attachments?: AttachmentInput[] }, context: Context) => accounts(context).send(callerOf(context), input, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.accounts.verify(call)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.messages.status", version: 1, effect: "observation", authorization: ["imessage.send"], attributes: BY_ACCOUNT,
    description: "What became of a message that the caller asked to send, by the idempotency key it was sent with, for up to 30 days: for when `imessage.messages.send` could not tell. After `not_sent` it is safe to send it with a new key. Sends nothing.",
    input: s.object({ account: account(), idempotencyKey: s.string({ minLength: 1, maxLength: 255 }) }), output: sendingSchema,
    handler: (input: { account: string; idempotencyKey: string }, context: Context) => accounts(context).sending(callerOf(context), input)
  }),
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
  description: `iMessage: send messages${attachments ? " with attachments" : ""}, and receive them and their receipts as durable events.`,
  display: { name: "iMessage", category: "messaging", docs: "https://github.com/rkendel1/appport-services/tree/main/providers/imessage" },
  configuration,
  capabilities: attachments ? capabilities(true) : IMESSAGE_CAPABILITIES,
  async start(context) {
    const started = new Accounts(context.config.accounts, context.log, attachments && { ...attachments, limits: context.config.attachments ?? {} });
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
