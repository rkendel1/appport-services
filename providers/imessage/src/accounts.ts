/** The accounts, who may use which, what is waiting for the application, and what became of each message sent. */
import { randomUUID } from "node:crypto";
import { AppPortError, type Principal } from "@appport/protocol";
import { effectFailed, outcomeUnknown, type EffectControl, type EffectVerification, type ExternalCallRecord, type ProviderHealth, type ProviderStartContext } from "@appport/core";
import { Attachments, safeName, TRANSFER_WAIT_MS, type AttachmentInput, type AttachmentLimits, type AttachmentStorage } from "./attachments.js";
import { Bridge, type BridgeEvent, type BridgeResult } from "./bridge.js";
import { conversationOf, digest, iso, messageId, some, toHandle, type Act, type EventType, type ImessageEvent } from "./contract.js";
import { Conversations, detailsOf, othersOf, participantOf, summaryOf } from "./conversations.js";

export interface AccountConfiguration { readonly socket: string; readonly tenant?: string | undefined }
export interface Caller { readonly principal?: Principal | undefined; readonly signal: AbortSignal; /** When the host answers for the call itself, in ms. */ readonly deadline?: number | undefined }
type Log = ProviderStartContext<unknown>["log"];
interface Account { readonly name: string; readonly tenant: string | undefined; readonly bridge: Bridge; readonly conversations: Conversations; readonly attachments?: Attachments | undefined }
/** Where attachments go. Without it an account carries text only. */
export interface AttachmentOptions { readonly storage: AttachmentStorage; readonly limits: AttachmentLimits; readonly retryMs?: readonly number[] | undefined }
interface Held { readonly position: number; readonly account: Account; readonly seq: number; readonly event: ImessageEvent }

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

  constructor(config: Readonly<Record<string, AccountConfiguration>>, log: Log, attachments?: AttachmentOptions) {
    this.#log = log;
    for (const [name, { socket, tenant }] of Object.entries(config)) {
      const say = (level: "info" | "warn", message: string) => log[level](`account=${name} ${message}`);
      const bridge = new Bridge(socket, { event: (seq, event) => this.#arrived(account, seq, event), log: say }, attachments !== undefined);
      const account: Account = { name, tenant, bridge, conversations: new Conversations({ name, bridge }), attachments: attachments && new Attachments({ name, tenant, bridge }, socket, attachments.storage, attachments.limits, say, attachments.retryMs) };
      this.#accounts.set(name, account);
    }
  }

  start(): void { for (const { bridge } of this.#accounts.values()) bridge.start(); }
  close(): void {
    this.#closed = true;
    for (const { bridge, attachments } of this.#accounts.values()) { attachments?.close(); bridge.close(); }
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
        waitingEvents: this.#held.filter((h) => h.account.name === name).length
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
  async #act(caller: Caller, name: string, capability: Act, idempotencyKey: string, effect: EffectControl, make: (account: Account, self: string, id: string) => { request: { type: string; [field: string]: unknown }; attachments?: readonly AttachmentInput[] | undefined } | Promise<{ request: { type: string; [field: string]: unknown } }>) {
    const account = this.#account(caller, name);
    const status = account.bridge.status;
    if (!status?.connected) throw unavailable(account.name, status ? "it is not connected to Apple" : "its bridge is not running");
    const id = messageId({ principalId: caller.principal?.id ?? "", idempotencyKey, account: account.name, capability });
    const facts = { account: account.name, message: id };
    const { request, attachments } = { attachments: undefined, ...(await make(account, status.account, id)) };
    const send = async (files?: unknown[]) => {
      // The files were read and checked before this. Nothing has left yet.
      await effect.begin(facts);
      if (caller.signal.aborted) throw effectFailed("imessage.NOT_SENT", "Nothing was sent: the call had ended", facts);
      const sent = await account.bridge.call({ ...request, guid: id, ...(files ? { attachments: files } : {}) }, files && TRANSFER_WAIT_MS);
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
    const { code, message } = sent.error;
    // The text of an error is kept in the host's record of the call, so it names nobody. The details are the caller's.
    // None is called `reason`: AppPort Services passes that on in place of the code.
    switch (code) {
      case "not_reachable": throw effectFailed("imessage.NOT_REACHABLE", "Not everyone can receive iMessage. Nothing was sent", { ...facts, recipients: sent.error.handles as string[] });
      case "rejected": throw effectFailed("imessage.REJECTED", "Apple refused it", { ...facts, status: (sent.error.status as number | null) ?? null });
      case "unknown_conversation": throw effectFailed("imessage.UNKNOWN_CONVERSATION", "Nothing has been seen of this conversation here. Nothing was sent", facts);
      case "not_a_member": throw effectFailed("imessage.NOT_A_MEMBER", "The account is no longer in this group. Nothing was sent", facts);
      case "busy": case "changed": throw effectFailed("imessage.BUSY", "The group is being changed, or was in the meantime. Nothing was sent", { ...facts, why: message });
      case "no_bridge": case "not_connected": case "lookup_failed": throw effectFailed("imessage.UNAVAILABLE", "Nothing was sent: the account is not connected", { ...facts, why: message });
      case "upload_failed": throw effectFailed("imessage.UPLOAD_FAILED", "The attachments could not be handed to Apple. Nothing was sent", { ...facts, why: message });
      case "invalid": case "not_sent": throw effectFailed("imessage.NOT_SENT", "Nothing was sent", { ...facts, why: message });
      default: throw outcomeUnknown("It may have been sent: Apple did not confirm it", { ...facts, why: message });
    }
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
    if (held()) return;
    if (event.kind === "attachment") {
      // An event only when it is stored, or given up. Until then the bridge keeps the offer.
      void account.attachments?.arrive(event["id"]).then((data) => {
        if (data && !held() && !this.#closed) this.#hold(account, seq, id, iso(event.at), { type: data.status === "stored" ? "attachment.received" : "attachment.failed", data });
      });
    } else this.#hold(account, seq, id, iso(event.at), this.#told(account, event));
  }

  #hold(account: Account, seq: number, id: string, at: string, told: { type: EventType; data: Record<string, unknown> }): void {
    this.#held.push({ position: (this.#position += 1), account, seq, event: { id, provider: "imessage", account: account.name, ...(account.tenant !== undefined ? { tenant: account.tenant } : {}), at, ...told } });
    for (const wake of [...this.#arrivals]) wake();
  }

  /** The provider-neutral form. Apple's own id of the message stays in it. */
  #told(account: Account, e: BridgeEvent): { type: EventType; data: Record<string, unknown> } {
    const self = account.bridge.status!.account;
    switch (e.kind) {
      case "delivered": case "read": return { type: `message.${e.kind}`, data: { message: e.guid, by: e.by } };
      case "unreadable": return { type: "message.unreadable", data: { message: e.guid, sender: e.sender } };
      case "other": return { type: "message.unsupported", data: { message: e.guid, sender: e.sender, what: e.what } };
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
            ...some("subject", e.subject), ...some("replyTo", e.replyTo), ...some("effect", e.effect), ...(e.link ? { link: { url: e.link.url, ...some("title", e.link.title), ...some("summary", e.link.summary), ...some("siteName", e.link.siteName) } } : {}),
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
