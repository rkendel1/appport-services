/**
 * `@appport/imessage`: iMessage as an AppPort provider (`appport.provider/2`), hosted like `@appport/physical`: the
 * operator's configuration names the accounts, the host starts it once, and it is decided per call who may use which.
 *
 * It never sees an Apple credential. Each account's connection to Apple belongs to a bridge process beside it.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, providerCapability, type ProviderCallContext, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";
import { Accounts, type Caller } from "./accounts.js";
import { accountSchema, eventSchema, recipient, sentSchema } from "./contract.js";

export const IMESSAGE_PROVIDER_VERSION = "0.1.0";

export interface ImessageRuntime { readonly accounts: Accounts }

export const imessageConfiguration = s.object({
  /** By the name applications use. */
  accounts: s.record(s.object({
    socket: s.string({ minLength: 1, description: "The path of the bridge's local socket" }),
    tenant: s.optional(s.string({ minLength: 1, description: "The one tenant that may use the account. Without it, only callers that work in no tenant" }))
  }))
});
export type ImessageConfiguration = Infer<typeof imessageConfiguration>;

type Context = ProviderCallContext<ImessageRuntime>;
const accounts = (context: Context) => context.provider.runtime.accounts;
const callerOf = (context: Context): Caller => ({ principal: context.principal ?? context.session?.principal, signal: context.signal });
const account = () => s.string({ minLength: 1, maxLength: 100, description: "The account to use, as `imessage.accounts.list` names it" });
/** AppPort Services tells its policy which account is asked for, so it can grant one and not another. */
const BY_ACCOUNT = { authorizationInputs: ["account"] };

/** What each refusal means, in the contract's own terms, so a client need not know this provider to know whether to try again. */
const FAILURES = [
  { code: "imessage.UNAVAILABLE", retry: "safe", effect: "none", description: "The account is not connected now; nothing was sent" },
  { code: "imessage.NOT_REACHABLE", retry: "safe", effect: "none", description: "A recipient cannot receive iMessage; nothing was sent to anyone" },
  { code: "imessage.NOT_SENT", retry: "safe", effect: "none", description: "The message could not be prepared for a recipient's device; nothing was sent" },
  { code: "imessage.REJECTED", retry: "safe", effect: "none", description: "Apple refused the message" }
] as const;

export const IMESSAGE_CAPABILITIES = [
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
    description: "Sends a text message from the account to one person, or to several as a group. `accepted` means that Apple took it; `imessage.message.delivered` says when it arrived. The idempotency key names this one message: asked again with it, nothing is sent twice. An answer that never came is reported as an unknown outcome and is not sent again.",
    idempotency: { required: true },
    input: s.object({ account: account(), to: s.array(recipient(), { minItems: 1, maxItems: 31 }), text: s.string({ minLength: 1, maxLength: 20_000 }) }),
    output: sentSchema,
    integration: { effects: [{ type: "imessage.message", description: "People receive a message from the account" }], failures: FAILURES.map((f) => ({ ...f })) },
    handler: (input: { account: string; to: string[]; text: string }, context: Context) => accounts(context).send(callerOf(context), input, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.accounts.verify(call)
  }),
  providerCapability<ImessageRuntime, any, any>({
    name: "imessage.events.read", version: 1, effect: "observation", authorization: ["imessage.consume"],
    description: "The next events, waiting up to `waitMs` for one. Passing the last cursor back confirms that everything up to it is stored, which releases it. For the application's own consumer, not for people or agents.",
    input: s.object({ cursor: s.optional(s.string({ maxLength: 100 })), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })), waitMs: s.optional(s.integer({ minimum: 0, maximum: 25_000 })) }),
    output: s.object({ events: s.array(eventSchema), cursor: s.string() }),
    handler: (input: any, context: Context) => accounts(context).readEvents(callerOf(context), input)
  })
];

export const imessage: ProviderDefinition<ImessageConfiguration, ImessageRuntime> = defineProvider<ImessageConfiguration, ImessageRuntime>({
  id: "imessage",
  version: IMESSAGE_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: "iMessage: send messages, and receive them and their receipts as durable events.",
  display: { name: "iMessage", category: "messaging", docs: "https://github.com/rkendel1/appport-services/tree/main/providers/imessage" },
  configuration: imessageConfiguration,
  capabilities: IMESSAGE_CAPABILITIES,
  async start(context) {
    const started = new Accounts(context.config.accounts, context.log);
    started.start();
    return { runtime: { accounts: started }, health: () => started.health(), close: async () => started.close() };
  }
});

export default imessage;
