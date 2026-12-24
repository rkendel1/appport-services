/** The accounts, who may use which, what is waiting for the application, and what became of each message sent. */
import { randomUUID } from "node:crypto";
import { AppPortError, type Principal } from "@appport/protocol";
import { effectFailed, outcomeUnknown, type EffectControl, type EffectVerification, type ExternalCallRecord, type ProviderHealth, type ProviderStartContext } from "@appport/core";
import { Bridge, type BridgeEvent } from "./bridge.js";
import { conversationOf, digest, messageId, toHandle, type EventType, type ImessageEvent } from "./contract.js";

export interface AccountConfiguration { readonly socket: string; readonly tenant?: string | undefined }
export interface Caller { readonly principal?: Principal | undefined; readonly signal: AbortSignal }
type Log = ProviderStartContext<unknown>["log"];
interface Account { readonly name: string; readonly tenant: string | undefined; readonly bridge: Bridge }
interface Held { readonly position: number; readonly account: Account; readonly seq: number; readonly event: ImessageEvent }

const iso = (ms: number | null | undefined) => new Date(ms ?? Date.now()).toISOString();
const unavailable = (account: string, why: string) => new AppPortError("imessage.UNAVAILABLE", `${account} cannot be used now: ${why}`, { retryable: true });

/** Which tenant the host resolved for the caller: `tenantId`, or FeltKit's attribute. Written by the host, never by the caller. */
function tenantOf(principal: Principal | undefined): string | undefined {
  const a = (principal?.attributes ?? {}) as { tenantId?: unknown; feltkitTenant?: { id?: unknown } };
  const tenant = a.tenantId ?? a.feltkitTenant?.id;
  return typeof tenant === "string" ? tenant : undefined;
}

export class Accounts {
  readonly #accounts = new Map<string, Account>();
  readonly #epoch = randomUUID().slice(0, 8);
  readonly #arrivals = new Set<() => void>();
  /** Taken by the application while the bridge was away: said to it when it brings the event again. */
  readonly #taken = new Set<string>();
  readonly #log: Log;
  #position = 0;
  #closed = false;
  #held: Held[] = [];

  constructor(config: Readonly<Record<string, AccountConfiguration>>, log: Log) {
    this.#log = log;
    for (const [name, { socket, tenant }] of Object.entries(config)) {
      const bridge = new Bridge(socket, { event: (seq, event) => this.#arrived(account, seq, event), log: (level, message) => log[level](`account=${name} ${message}`) });
      const account: Account = { name, tenant, bridge };
      this.#accounts.set(name, account);
    }
  }

  start(): void { for (const { bridge } of this.#accounts.values()) bridge.start(); }
  close(): void {
    this.#closed = true;
    for (const { bridge } of this.#accounts.values()) bridge.close();
    for (const wake of [...this.#arrivals]) wake();
  }

  health(): ProviderHealth {
    const down = [...this.#accounts.values()].filter(({ bridge }) => !bridge.status?.connected || bridge.status.registrationNeeded).map(({ name, bridge }) => `${name}: ${!bridge.status ? "no bridge" : bridge.status.registrationNeeded ? "registration needed" : "not connected to Apple"}`);
    return down.length ? { state: "degraded", detail: down.join("; ") } : { state: "ready" };
  }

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

  async send(caller: Caller, input: { account: string; to: readonly string[]; text: string }, idempotencyKey: string, effect: EffectControl) {
    const account = this.#account(caller, input.account);
    const to = [...new Set(input.to.map(toHandle))];
    const status = account.bridge.status;
    if (!status?.connected) throw unavailable(account.name, status ? "it is not connected to Apple" : "its bridge is not running");
    const id = messageId({ principalId: caller.principal?.id ?? "", idempotencyKey, account: account.name });
    const facts = { account: account.name, message: id };
    await effect.begin(facts);
    const sent = await account.bridge.call({ type: "send", guid: id, to, text: input.text });
    // Who and what is never logged, only that.
    this.#log.info(`account=${account.name} message=${id} ${sent.ok ? "accepted" : sent.error.code}`);
    if (sent.ok) return { id, account: account.name, conversation: conversationOf(status.account, sent.value.to, sent.value.group), at: iso(sent.value.at), status: "accepted" as const };
    const { code, message } = sent.error;
    // The text of an error is kept in the host's record of the call, so it names nobody. The details are the caller's.
    switch (code) {
      case "not_reachable": throw effectFailed("imessage.NOT_REACHABLE", "Not every recipient can receive iMessage", { ...facts, recipients: sent.error.handles as string[] });
      case "rejected": throw effectFailed("imessage.REJECTED", "Apple refused the message", { ...facts, status: (sent.error.status as number | null) ?? null });
      case "no_bridge": case "not_connected": case "lookup_failed": throw effectFailed("imessage.UNAVAILABLE", "The message was not sent: the account is not connected", { ...facts, reason: message });
      case "invalid": case "not_sent": throw effectFailed("imessage.NOT_SENT", "The message was not sent", { ...facts, reason: message });
      default: throw outcomeUnknown("The message may have been sent: Apple did not confirm it", { ...facts, reason: message });
    }
  }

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

  // ── Events ──────────────────────────────────────────────────────────────────────────────────────────────────────

  #arrived(account: Account, seq: number, event: BridgeEvent): void {
    const id = digest(`${account.name}\0${event.key}`);
    if (this.#taken.delete(id)) { account.bridge.acknowledge(seq); return; }
    if (this.#held.some((h) => h.event.id === id && h.seq === seq && h.account === account)) return;
    const told = this.#told(account, event);
    this.#held.push({ position: (this.#position += 1), account, seq, event: { id, provider: "imessage", account: account.name, ...(account.tenant !== undefined ? { tenant: account.tenant } : {}), at: iso(event.at), ...told } });
    for (const wake of [...this.#arrivals]) wake();
  }

  /** The provider-neutral form. Apple's own id of the message stays in it. */
  #told(account: Account, e: BridgeEvent): { type: EventType; data: Record<string, unknown> } {
    const self = account.bridge.status!.account;
    switch (e.kind) {
      case "delivered": case "read": return { type: `message.${e.kind}`, data: { message: e.guid, by: e.by } };
      case "unreadable": return { type: "message.unreadable", data: { message: e.guid, sender: e.sender } };
      case "other": return { type: "message.unsupported", data: { message: e.guid, sender: e.sender, what: e.what } };
      case "message": {
        const people: string[] = [...new Set<string>([...e.participants, e.sender])];
        const some = <T>(key: string, value: T | null | undefined) => (value === null || value === undefined ? {} : { [key]: value });
        return {
          type: e.sender === self ? "message.sent" : "message.received",
          data: {
            id: e.guid, conversation: conversationOf(self, people, e.group, e.groupName), sender: e.sender, recipients: people.filter((p) => p !== e.sender), at: iso(e.at), text: e.text,
            ...some("subject", e.subject), ...some("replyTo", e.replyTo), ...(e.link ? { link: { url: e.link.url, ...some("title", e.link.title) } } : {}),
            attachments: (e.attachments as Array<{ name: string; mimeType: string | null; size: number | null }>).map((a) => ({ name: a.name, ...some("mimeType", a.mimeType), ...some("size", a.size) }))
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
