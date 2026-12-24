/** The accounts, who may use which, what is waiting for the application, and what became of each message sent. */
import { randomUUID } from "node:crypto";
import { AppPortError, type Principal } from "@appport/protocol";
import { effectFailed, outcomeUnknown, type EffectControl, type EffectVerification, type ExternalCallRecord, type ProviderHealth, type ProviderStartContext } from "@appport/core";
import { Attachments, safeName, TRANSFER_WAIT_MS, type AttachmentInput, type AttachmentLimits, type AttachmentStorage } from "./attachments.js";
import { Bridge, type BridgeError, type BridgeEvent, type BridgeResult } from "./bridge.js";
import { conversationOf, digest, INTERACTIONS, iso, messageId, some, toHandle, type Act, type EventType, type ImessageEvent, type Interaction, type Reaction } from "./contract.js";
import { Conversations, detailsOf, idOf, othersOf, participantOf, summaryOf } from "./conversations.js";
import { Presence, TYPING_SECONDS } from "./presence.js";
import { deliveryOf, readingOf, type Receipts } from "./receipts.js";

export interface AccountConfiguration { readonly socket: string; readonly tenant?: string | undefined }
export interface Caller { readonly principal?: Principal | undefined; readonly signal: AbortSignal; /** When the host answers for the call itself, in ms. */ readonly deadline?: number | undefined }
type Log = ProviderStartContext<unknown>["log"];
interface Account { readonly name: string; readonly tenant: string | undefined; readonly bridge: Bridge; readonly conversations: Conversations; readonly presence: Presence; readonly attachments?: Attachments | undefined }
/** Where attachments go. Without it an account carries text only. */
export interface AttachmentOptions { readonly storage: AttachmentStorage; readonly limits: AttachmentLimits; readonly retryMs?: readonly number[] | undefined }
interface Held { readonly position: number; readonly account: Account; readonly seq: number; readonly event: ImessageEvent }
type Told = { type: EventType; data: Record<string, unknown> };
type Request = { type: string; [field: string]: unknown };
/** The message that something is done to, and its conversation. */
export interface Target { readonly account: string; readonly conversation: string; readonly message: string }

const ONE_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const KEEP = "Nothing was sent";
/**
 * What the bridge says when it did not do something, and what a caller is told of it. The text of an error is kept in
 * the host's record of the call, so it names nobody. The details are the caller's. None is called `reason`: AppPort
 * Services passes that on in place of the code.
 */
const NOT_DONE: Readonly<Record<string, readonly [code: string, message: string]>> = {
  not_reachable: ["NOT_REACHABLE", `Not everyone can receive iMessage. ${KEEP}`],
  rejected: ["REJECTED", "Apple refused it"],
  unknown_conversation: ["UNKNOWN_CONVERSATION", `Nothing has been seen of this conversation here. ${KEEP}`],
  not_a_member: ["NOT_A_MEMBER", `The account is no longer in this group. ${KEEP}`],
  busy: ["BUSY", `It is being changed, or was in the meantime. ${KEEP}`],
  changed: ["BUSY", `It is being changed, or was in the meantime. ${KEEP}`],
  no_bridge: ["UNAVAILABLE", `${KEEP}: the account is not connected`],
  not_connected: ["UNAVAILABLE", `${KEEP}: the account is not connected`],
  lookup_failed: ["UNAVAILABLE", `${KEEP}: the account is not connected`],
  not_offered: ["NOT_OFFERED", `What runs this account does not offer it. ${KEEP}`],
  upload_failed: ["UPLOAD_FAILED", `The attachments could not be handed to Apple. ${KEEP}`],
  invalid: ["NOT_SENT", KEEP],
  not_sent: ["NOT_SENT", KEEP],
  unknown_message: ["UNKNOWN_MESSAGE", `Nothing is known of this message in this conversation. ${KEEP}`],
  not_own_message: ["NOT_OWN_MESSAGE", `This message was not sent by the account over AppPort. ${KEEP}`],
  unsupported_message: ["UNSUPPORTED_MESSAGE", `It cannot be done to a message of this kind. ${KEEP}`],
  message_unsent: ["MESSAGE_UNSENT", `The message was taken back. ${KEEP}`],
  too_late: ["TOO_LATE", `Apple's time for it is over. ${KEEP}`],
  edited_too_often: ["EDITED_TOO_OFTEN", `The message was edited five times, and Apple allows no more. ${KEEP}`],
  own_message: ["OWN_MESSAGE", `The account sent this message itself. ${KEEP}`],
  superseded: ["SUPERSEDED", `Another call said since then that the account types, or has stopped. ${KEEP}`],
  unsupported_reaction: ["REACTION_NOT_SUPPORTED", `Not everyone has a device that shows any emoji as a reaction. ${KEEP}`]
};

const notOffered = (account: string) => new AppPortError("imessage.NOT_OFFERED", NOT_DONE["not_offered"]![1], { details: { account } });
const unavailable = (account: string, why: string) => new AppPortError("imessage.UNAVAILABLE", `${account} cannot be used now: ${why}`, { retryable: true });

/** Which tenant the host resolved for the caller: `tenantId`, or FeltKit's attribute. Written by the host, never by the caller. */
function tenantOf(principal: Principal | undefined): string | undefined {
  const a = (principal?.attributes ?? {}) as { tenantId?: unknown; feltkitTenant?: { id?: unknown } };
  const tenant = a.tenantId ?? a.feltkitTenant?.id;
  return typeof tenant === "string" ? tenant : undefined;
}

/**
 * A host gives a call so long, and an upload may take longer. Then this answers in time that the outcome is not known
 * yet, which `verify` settles, while the bridge goes on. Before anything began the host may answer for itself.
 */
async function answeredBy(deadline: number | undefined, effect: EffectControl, sent: Promise<BridgeResult>): Promise<BridgeResult> {
  if (deadline === undefined) return sent;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<BridgeResult>((resolve) => {
    timer = setTimeout(() => { if (effect.begun) resolve({ ok: false, error: { code: "gone", message: "it is still being sent" } }); }, Math.max(0, deadline - Date.now() - 1_000));
  });
  try { return await Promise.race([sent, late]); } finally { clearTimeout(timer); sent.catch(() => undefined); }
}

export class Accounts {
  readonly #accounts = new Map<string, Account>();
  readonly #epoch = randomUUID().slice(0, 8);
  readonly #arrivals = new Set<() => void>();
  /** Taken by the application while the bridge was away: said to it when it brings the event again. */
  readonly #taken = new Set<string>();
  /** Messages being sent that the bridge may not have heard of yet. */
  readonly #sending = new Set<string>();
  readonly #log: Log;
  #position = 0;
  #closed = false;
  #held: Held[] = [];

  constructor(config: Readonly<Record<string, AccountConfiguration>>, log: Log, attachments?: AttachmentOptions, typingSeconds = TYPING_SECONDS) {
    this.#log = log;
    for (const [name, { socket, tenant }] of Object.entries(config)) {
      const say = (level: "info" | "warn", message: string) => log[level](`account=${name} ${message}`);
      const presence = new Presence({ name, tenant }, typingSeconds * 1_000);
      const bridge = new Bridge(socket, {
        event: (seq, event) => this.#arrived(account, seq, event), away: () => presence.clear(), log: say,
        typing: (t) => presence.heard({ id: t.guid, conversation: summaryOf(bridge.status!.account, t.conversation), participant: t.sender, typing: t.typing, at: t.at })
      }, attachments !== undefined);
      const account: Account = { name, tenant, bridge, conversations: new Conversations({ name, bridge }), presence, attachments: attachments && new Attachments({ name, tenant, bridge }, socket, attachments.storage, attachments.limits, say, attachments.retryMs) };
      this.#accounts.set(name, account);
    }
  }

  start(): void { for (const { bridge } of this.#accounts.values()) bridge.start(); }
  close(): void {
    this.#closed = true;
    for (const { bridge, attachments, presence } of this.#accounts.values()) { attachments?.close(); presence.close(); bridge.close(); }
    for (const wake of [...this.#arrivals]) wake();
  }

  health(): ProviderHealth {
    const down = [...this.#accounts.values()].filter(({ bridge }) => !bridge.status?.connected || bridge.status.registrationNeeded).map(({ name, bridge }) => `${name}: ${!bridge.status ? "no bridge" : bridge.status.registrationNeeded ? "registration needed" : "not connected to Apple"}`);
    return down.length ? { state: "degraded", detail: down.join("; ") } : { state: "ready" };
  }

  /** The conversations of an account that is the caller's to use. */
  conversations(caller: Caller, account: string): Conversations { return this.#account(caller, account).conversations; }

  // ── Accounts and recipients ─────────────────────────────────────────────────────────────────────────────────────

  list(caller: Caller) {
    const tenant = tenantOf(caller.principal);
    return {
      items: [...this.#accounts.values()].filter((a) => a.tenant === tenant).map(({ name, bridge: { status } }) => ({
        account: name,
        handle: status?.account ?? null,
        state: status?.registrationNeeded ? "registration_needed" as const : status?.connected ? "connected" as const : "disconnected" as const,
        ...(status?.registrationExpiresAt ? { registrationExpiresAt: iso(status.registrationExpiresAt) } : {}),
        waitingEvents: this.#held.filter((h) => h.account.name === name).length,
        // What was heard of a message is there also while Apple is not.
        interactions: Object.fromEntries(INTERACTIONS.map((what) => [what, status && !status.acts?.includes(what) ? "unavailable" as const : status && (status.connected || what === "delivery" || what === "read.receipts") ? "available" as const : "disconnected" as const])) as Record<Interaction, "available" | "unavailable" | "disconnected">
      }))
    };
  }

  /** An account of another tenant does not exist for this caller. */
  #account(caller: Caller, name: string): Account {
    const account = this.#accounts.get(name);
    if (!account || account.tenant !== tenantOf(caller.principal)) throw new AppPortError("NOT_FOUND", `There is no account "${name}"`);
    return account;
  }

  async resolve(caller: Caller, input: { account: string; recipients: readonly string[] }) {
    const account = this.#account(caller, input.account);
    const handles = input.recipients.map(toHandle);
    const found = await account.bridge.call({ type: "resolve", handles: [...new Set(handles)] });
    if (!found.ok) throw unavailable(account.name, found.error.message);
    const devices = new Map((found.value as Array<{ handle: string; devices: number }>).map((f) => [f.handle, f.devices]));
    return { items: handles.map((handle, i) => ({ recipient: input.recipients[i]!, handle, reachable: (devices.get(handle) ?? 0) > 0 })) };
  }

  // ── Sending ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * One act: begun, handed to the bridge, which does it once whatever happens, and answered for what became of it. Who
   * and what is never logged, only that.
   */
  async #act(caller: Caller, name: string, capability: Act, idempotencyKey: string, effect: EffectControl, make: (account: Account, self: string, id: string) => { request: Request; attachments?: readonly AttachmentInput[] | undefined } | Promise<{ request: Request }>, needs?: Interaction) {
    const account = this.#account(caller, name);
    const status = account.bridge.status;
    const offered = () => !needs || !account.bridge.status || account.bridge.status.acts?.includes(needs) === true;
    if (!offered()) throw notOffered(account.name);
    if (!status?.connected) throw unavailable(account.name, status ? "it is not connected to Apple" : "its bridge is not running");
    const id = messageId({ principalId: caller.principal?.id ?? "", idempotencyKey, account: account.name, capability });
    const facts = { account: account.name, message: id };
    const { request, attachments } = { attachments: undefined, ...(await make(account, status.account, id)) };
    const send = async (files?: unknown[]) => {
      // The files were read and checked before this. Nothing has left yet.
      await effect.begin(facts);
      if (caller.signal.aborted) throw effectFailed("imessage.NOT_SENT", "Nothing was sent: the call had ended", facts);
      // Another bridge may have come meanwhile, and one that knows nothing of replies would send an ordinary message.
      const sent: BridgeResult = offered() ? await account.bridge.call({ ...request, guid: id, ...(files ? { attachments: files } : {}) }, files && TRANSFER_WAIT_MS) : { ok: false, error: { code: "not_offered", message: "it does not offer it" } };
      this.#log.info(`account=${account.name} message=${id} ${sent.ok ? "accepted" : sent.error.code}`);
      return sent;
    };
    this.#sending.add(id);
    const sending = (attachments?.length ? account.attachments!.sending(attachments, caller, send) : send()).finally(() => this.#sending.delete(id));
    const sent = await answeredBy(caller.deadline, effect, sending);
    if (sent.ok) {
      const { to, group, name: called, direct, at } = sent.value;
      return { id, account: account.name, conversation: conversationOf(status.account, to, group, called, direct), at: iso(at), status: "accepted" as const };
    }
    throw this.#notDone(sent.error, facts, "It may have been sent: Apple did not confirm it");
  }

  /** What a caller is told of something that was not done, or of which that is not known. */
  #notDone(error: BridgeError, facts: Record<string, string>, unknown: string): Error {
    const { code, message } = error;
    const known = NOT_DONE[code];
    if (!known) return outcomeUnknown(unknown, { ...facts, why: message });
    const { handles, status: said } = error as { handles?: string[]; status?: number | null };
    const details: Record<string, string[] | string | number | null> = handles ? { recipients: handles } : code === "rejected" ? { status: said ?? null } : { why: message };
    return effectFailed(`imessage.${known[0]}`, known[1], { ...facts, ...details });
  }

  send(caller: Caller, input: { account: string; to?: readonly string[] | undefined; conversation?: string | undefined; text?: string | undefined; attachments?: readonly AttachmentInput[] | undefined }, idempotencyKey: string, effect: EffectControl) {
    return this.#act(caller, input.account, "imessage.messages.send", idempotencyKey, effect, () => {
      const { conversation, text = "", attachments } = input;
      if (!text && !attachments?.length) throw new AppPortError("INVALID_INPUT", "A message has a text, attachments, or both");
      if ((conversation === undefined) === (input.to === undefined)) throw new AppPortError("INVALID_INPUT", "A message goes either `to` people or into a `conversation`");
      // Two people's conversation is called what the other one is.
      const where = conversation?.startsWith("group:") ? { group: conversation } : { to: [...new Set((input.to ?? [conversation!]).map(toHandle))] };
      return { request: { type: "send", ...where, text }, attachments };
    });
  }

  // ── What is done to a message ───────────────────────────────────────────────────────────────────────────────────

  /** A message of its own, which names the one that it answers as Apple does. */
  async reply(caller: Caller, input: Target & { text?: string | undefined; attachments?: readonly AttachmentInput[] | undefined }, idempotencyKey: string, effect: EffectControl) {
    const sent = await this.#act(caller, input.account, "imessage.messages.reply", idempotencyKey, effect, () => {
      const { conversation, message: replyTo, text = "", attachments } = input;
      if (!text && !attachments?.length) throw new AppPortError("INVALID_INPUT", "A reply has a text, attachments, or both");
      const id = idOf(conversation);
      return { request: { type: "send", ...(id.startsWith("group:") ? { group: id } : { to: [id] }), text, replyTo }, attachments };
    }, "reply");
    return { ...sent, message: input.message };
  }

  react(caller: Caller, input: Target & { reaction: Reaction; emoji?: string | undefined; remove?: boolean | undefined }, idempotencyKey: string, effect: EffectControl) {
    const { reaction, emoji, remove } = input;
    if ((reaction === "emoji") !== (emoji !== undefined)) throw new AppPortError("INVALID_INPUT", "`emoji` goes with the reaction `emoji`, and with no other");
    if (emoji !== undefined && !ONE_EMOJI.test(emoji)) throw new AppPortError("INVALID_INPUT", "`emoji` is one emoji");
    return this.#toMessage(caller, "react", input, { reaction, ...some("emoji", emoji), remove: remove === true }, idempotencyKey, effect);
  }
  edit(caller: Caller, input: Target & { text: string }, idempotencyKey: string, effect: EffectControl) { return this.#toMessage(caller, "edit", input, { text: input.text }, idempotencyKey, effect); }
  unsend(caller: Caller, input: Target, idempotencyKey: string, effect: EffectControl) { return this.#toMessage(caller, "unsend", input, {}, idempotencyKey, effect); }

  /** Whose the message is, and whether it is too late, is known where messages are sent and received: the bridge decides it. */
  async #toMessage(caller: Caller, what: "react" | "edit" | "unsend", { account, conversation, message }: Target, how: object, idempotencyKey: string, effect: EffectControl) {
    const done = await this.#act(caller, account, `imessage.messages.${what}`, idempotencyKey, effect, () => ({ request: { type: "act", do: what, conversation: idOf(conversation), message, ...how } }), what);
    return { ...done, message };
  }

  // ── What people's devices have said, and what passes ─────────────────────────────────────────────────────────────

  /** An account that offers this, or whose bridge is away, so that nobody can say whether it does. */
  #offering(caller: Caller, name: string, what: Interaction): Account {
    const account = this.#account(caller, name);
    const { status } = account.bridge;
    if (status && !status.acts?.includes(what)) throw notOffered(account.name);
    return account;
  }

  async #heardOf(caller: Caller, what: "delivery" | "read.receipts", input: { account: string; message: string }) {
    const account = this.#offering(caller, input.account, what);
    const found = await account.bridge.call({ type: "receipts", guid: input.message }, 10_000);
    if (found.ok) return { name: account.name, self: account.bridge.status?.account ?? "", known: found.value as Receipts };
    if (found.error.code === "unknown_message") throw new AppPortError("imessage.UNKNOWN_MESSAGE", "Nothing is known of this message here, or no longer");
    throw unavailable(account.name, found.error.message);
  }
  async delivery(caller: Caller, input: { account: string; message: string }) {
    const { name, self, known } = await this.#heardOf(caller, "delivery", input);
    return deliveryOf(name, self, input.message, known);
  }
  async readReceipts(caller: Caller, input: { account: string; message: string }) {
    const { name, self, known } = await this.#heardOf(caller, "read.receipts", input);
    return readingOf(name, self, input.message, known);
  }

  /** Said once, now or not at all: there is nothing to look up afterwards, and nobody says what became of it. */
  async #say(caller: Caller, name: string, what: "read.mark" | "typing.send", request: Request, facts: Record<string, string>, effect: EffectControl): Promise<{ state: "dispatched" | "accepted"; at: number }> {
    const account = this.#offering(caller, name, what);
    const { status } = account.bridge;
    if (!status?.connected) throw unavailable(account.name, status ? "it is not connected to Apple" : "its bridge is not running");
    await effect.begin({ account: account.name, ...facts });
    if (caller.signal.aborted) throw effectFailed("imessage.NOT_SENT", "Nothing was sent: the call had ended", { account: account.name, ...facts });
    const said = await answeredBy(caller.deadline, effect, account.bridge.call(request, 30_000));
    this.#log.info(`account=${account.name} ${what} ${said.ok ? said.value.state : said.error.code}`);
    if (!said.ok) throw this.#notDone(said.error, { account: account.name, ...facts }, "It may have been sent, and is not sent again");
    return said.value;
  }
  async markRead(caller: Caller, { account, conversation, message }: Target, effect: EffectControl) {
    const { at } = await this.#say(caller, account, "read.mark", { type: "read", conversation: idOf(conversation), message }, { message }, effect);
    return { account, conversation: idOf(conversation), message, at: iso(at), status: "dispatched" as const };
  }
  async type(caller: Caller, typing: boolean, { account, conversation }: { account: string; conversation: string }, effect: EffectControl) {
    const { state, at } = await this.#say(caller, account, "typing.send", { type: "typing", conversation: idOf(conversation), typing }, {}, effect);
    return { account, conversation: idOf(conversation), typing, at: iso(at), status: state };
  }
  async typing(caller: Caller, { account: name, ...input }: { account: string; cursor?: string | undefined; waitMs?: number | undefined }) {
    const { bridge, presence } = this.#offering(caller, name, "typing");
    const found = await presence.read(input, caller.signal);
    return { observing: bridge.status?.connected === true && bridge.status.acts?.includes("typing") === true, ...found };
  }

  // ── Groups ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** With Apple a group is made by the first message to it. */
  create(caller: Caller, input: { account: string; participants: readonly string[]; name?: string | undefined; text: string }, idempotencyKey: string, effect: EffectControl) {
    return this.#act(caller, input.account, "imessage.groups.create", idempotencyKey, effect, (_account, self) => {
      const to = othersOf(self, input.participants);
      if (to.length < 2) throw new AppPortError("INVALID_INPUT", "A group has at least two people besides the account");
      return { request: { type: "send", new: true, to, text: input.text, ...some("name", input.name) } };
    });
  }

  async change(caller: Caller, how: "add" | "remove", input: { account: string; conversation: string; participants: readonly string[] }, idempotencyKey: string, effect: EffectControl) {
    let people: string[] = [];
    const done = await this.#act(caller, input.account, `imessage.groups.participants.${how}`, idempotencyKey, effect, async ({ bridge, conversations }, self, id) => {
      people = othersOf(self, input.participants);
      // Asked again with the same key, it may be done already: then the bridge says so, and does not look at the rest.
      const before = await bridge.call({ type: "outcome", guid: id });
      const done = before.ok || before.error.code === "in_progress";
      return { request: { type: "change", group: input.conversation, ...(done ? { from: [], to: people } : await conversations.change(input.conversation, how, people)) } };
    });
    return { ...done, added: how === "add" ? people : [], removed: how === "add" ? [] : people };
  }

  // ── What became of it ───────────────────────────────────────────────────────────────────────────────────────────

  /** What the bridge has recorded of a message. Never sends anything. */
  async verify(call: ExternalCallRecord): Promise<EffectVerification> {
    const { account: name, message } = (call.detail ?? {}) as { account?: string; message?: string };
    const account = this.#accounts.get(name ?? "");
    if (!account || !message) return { outcome: "unknown", reason: "the account it was sent from is not configured" };
    const found = await account.bridge.call({ type: "outcome", guid: message });
    const evidence = { account: account.name, message };
    if (found.ok && found.value.state === "accepted") return { outcome: "succeeded", evidence: { ...evidence, status: "accepted" } };
    if (found.ok && found.value.state === "rejected") return { outcome: "failed", evidence: { ...evidence, status: "rejected" } };
    // The bridge writes a message down before it sends it.
    if (!found.ok && found.error.code === "unknown_message") return { outcome: "failed", evidence: { ...evidence, status: "never sent" } };
    return { outcome: "unknown", reason: found.ok ? "Apple has not confirmed it" : found.error.message };
  }

  /** The same for whoever sent it, who knows it by the key they chose. */
  async sending(caller: Caller, input: { account: string; idempotencyKey: string; capability?: Act | undefined }) {
    const account = this.#account(caller, input.account);
    const id = messageId({ principalId: caller.principal?.id ?? "", idempotencyKey: input.idempotencyKey, account: account.name, capability: input.capability });
    if (this.#sending.has(id)) return { id, status: "sending" as const };
    const found = await account.bridge.call({ type: "outcome", guid: id });
    if (found.ok) return { id, status: found.value.state as "accepted" | "rejected" | "unconfirmed" };
    if (found.error.code === "in_progress") return { id, status: "sending" as const };
    if (found.error.code === "unknown_message") return { id, status: "not_sent" as const };
    throw unavailable(account.name, found.error.message);
  }

  // ── Attachments ─────────────────────────────────────────────────────────────────────────────────────────────────

  attachment(caller: Caller, input: { account: string; id: string }) {
    return this.#account(caller, input.account).attachments!.get(input.id);
  }
  download(caller: Caller, input: { account: string; id: string; waitMs?: number | undefined }) {
    return this.#account(caller, input.account).attachments!.download(input.id, input.waitMs ?? 0, caller.signal);
  }

  // ── Events ──────────────────────────────────────────────────────────────────────────────────────────────────────

  #arrived(account: Account, seq: number, event: BridgeEvent): void {
    const id = digest(`${account.name}\0${event.key}`);
    if (this.#taken.delete(id)) { account.bridge.acknowledge(seq); return; }
    const held = () => this.#held.some((h) => h.event.id === id && h.seq === seq && h.account === account);
    if (event["unsent"]) {
      // Told again, without what its sender has taken back meanwhile. That goes for what waits here too.
      this.#held = this.#held.map((h) => (h.event.id === id && h.account === account ? { ...h, event: { ...h.event, ...this.#told(account, event) } } : h));
    }
    if (event.kind === "unsend") {
      const { message, whole, part } = event as BridgeEvent & { message: string; whole: boolean | null; part: string | null };
      this.#held = this.#held.filter(({ account: a, event: { type, data } }) => !(a === account && type.startsWith("attachment.") && data["message"] === message && (whole !== false || data["id"] === part)));
    }
    if (held()) return;
    if (event.kind === "attachment") {
      // An event only when it is stored, or given up. Until then the bridge keeps the offer.
      void account.attachments?.arrive(event["id"]).then((data) => {
        if (data && !held() && !this.#closed) this.#hold(account, seq, id, iso(event.at), { type: data.status === "stored" ? "attachment.received" : "attachment.failed", data });
      });
    } else this.#hold(account, seq, id, iso(event.at), this.#told(account, event));
  }

  #hold(account: Account, seq: number, id: string, at: string, told: Told): void {
    this.#held.push({ position: (this.#position += 1), account, seq, event: { id, provider: "imessage", account: account.name, ...(account.tenant !== undefined ? { tenant: account.tenant } : {}), at, ...told } });
    for (const wake of [...this.#arrivals]) wake();
  }

  /** The provider-neutral form. Apple's own id of the message stays in it. */
  #told(account: Account, e: BridgeEvent): Told {
    const self = account.bridge.status!.account;
    const target = () => ({ id: e.guid, message: e["message"], sender: e["sender"], ...(e["conversation"] ? { conversation: summaryOf(self, e["conversation"]) } : {}), ...(typeof e["sentAt"] === "number" ? { sentAt: iso(e["sentAt"]) } : {}), ...some("part", e["part"]) });
    switch (e.kind) {
      case "delivered": case "read": {
        const receipt = { message: e.guid, by: e.by, ...(e["conversation"] ? { conversation: summaryOf(self, e["conversation"]) } : {}) };
        return e.kind === "read" ? { type: "message.read", data: { ...receipt, own: e.by === self } } : { type: "message.delivered", data: receipt };
      }
      case "unreadable": return { type: "message.unreadable", data: { message: e.guid, sender: e.sender } };
      case "other": return { type: "message.unsupported", data: { message: e.guid, sender: e.sender, what: e.what } };
      case "reaction": return { type: "message.reaction", data: { ...target(), reaction: e["reaction"], ...some("emoji", e["emoji"]), added: e["added"] } };
      case "edit": return { type: "message.edited", data: { ...target(), ...(e["unsent"] ? {} : some("text", e["text"])) } };
      case "unsend": return { type: "message.unsent", data: { ...target(), ...some("whole", e["whole"]) } };
      case "attachment": throw new TypeError("told when it is stored");
      case "conversation": {
        const about = { conversation: summaryOf(self, e.conversation), member: e.conversation.member, source: e.source, by: e.by, details: detailsOf(e.conversation) };
        switch (e.what) {
          case "members": return { type: "conversation.members.changed", data: { ...about, added: e.added, removed: e.removed } };
          case "updated": return { type: "conversation.updated", data: { ...about, changed: e.changed, ...some("previousName", e.previousName) } };
          case "participant": return { type: "participant.discovered", data: { ...about, participant: participantOf(e.handle) } };
          default: return { type: "conversation.discovered", data: about };
        }
      }
      case "message": {
        const people: string[] = [...new Set<string>([...e.participants, e.sender])];
        const attachments = e.attachments as Array<{ id?: string; name: string; mimeType: string | null; size: number | null }>;
        // Apple's devices put a mark into the text where an attachment stands.
        const text = attachments.length ? (e.text as string).replaceAll("\uFFFC", "").trim() : e.text;
        return {
          type: e.sender === self ? "message.sent" : "message.received",
          data: {
            id: e.guid, conversation: conversationOf(self, people, e.group, e.groupName, e.direct), sender: e.sender, recipients: people.filter((p) => p !== e.sender), at: iso(e.at), text,
            ...(e["unsent"] ? { unsentAt: iso(e["unsent"]) } : {}), ...some("subject", e.subject), ...some("replyTo", e.replyTo), ...some("effect", e.effect), ...(e.link ? { link: { url: e.link.url, ...some("title", e.link.title), ...some("summary", e.link.summary), ...some("siteName", e.link.siteName) } } : {}),
            attachments: attachments.map((a) => ({ ...(account.attachments ? some("id", a.id) : {}), name: safeName(a.name), ...some("mimeType", a.mimeType), ...some("size", a.size) }))
          }
        };
      }
    }
  }

  /**
   * The next events. A cursor passed back says that everything up to it is stored: only then does the bridge forget it.
   * One consumer per tenant, and one for the accounts of none.
   */
  async readEvents(caller: Caller, options: { cursor?: string | undefined; limit?: number | undefined; waitMs?: number | undefined }) {
    const tenant = tenantOf(caller.principal);
    const mine = (h: Held) => h.account.tenant === tenant;
    const [epoch, seen] = (options.cursor ?? "").split(".");
    let position = 0;
    // A cursor from before a restart releases nothing here: whatever was not released then is coming again.
    if (epoch === this.#epoch && /^\d+$/.test(seen ?? "")) {
      position = Number(seen);
      for (const h of this.#held.filter((h) => h.position <= position && mine(h))) {
        if (h.account.bridge.status) h.account.bridge.acknowledge(h.seq);
        else this.#taken.add(h.event.id);
      }
      this.#held = this.#held.filter((h) => h.position > position || !mine(h));
    }
    const take = () => this.#held.filter((h) => h.position > position && mine(h)).slice(0, options.limit ?? 100);
    const until = Date.now() + (options.waitMs ?? 0);
    let page = take();
    while (!page.length && Date.now() < until && !caller.signal.aborted && !this.#closed) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); caller.signal.removeEventListener("abort", done); this.#arrivals.delete(done); resolve(); };
        const timer = setTimeout(done, until - Date.now());
        caller.signal.addEventListener("abort", done, { once: true });
        this.#arrivals.add(done);
      });
      page = take();
    }
    if (caller.signal.aborted) throw new AppPortError("CANCELLED", "The read was cancelled");
    return { events: page.map((h) => h.event), cursor: `${this.#epoch}.${page.at(-1)?.position ?? position}` };
  }
}
