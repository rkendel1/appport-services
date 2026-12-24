/** Stands in for the bridge process: the same protocol, no Apple and no iMessage. The real one is tested in bridges/imessage/e2e. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface Sent { guid: string; to?: string[]; group?: string; new?: boolean; name?: string; text: string; replyTo?: string; attachments?: Array<{ name: string; mimeType: string; size: number; sha256: string; content: Buffer }> }
export interface Acted { guid: string; do: string; conversation: string; message: string; [field: string]: unknown }
export interface Changed { guid: string; group: string; from: string[]; to: string[] }
type Answer = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> } | "silence" | "vanish";

/** What a client has to ask for, and by which word. */
const ASKED_FOR: Record<string, string> = { attachment: "attachments", conversation: "conversations", reaction: "interactions", edit: "interactions", unsend: "interactions" };

export class FakeBridge {
  readonly dir = mkdtempSync(join(tmpdir(), "imessage-bridge-"));
  readonly socket = join(this.dir, "bridge.sock");
  readonly files = join(this.dir, "bridge.files");
  readonly sends: Sent[] = [];
  /** What the bridge keeps of an attachment, and what Apple would have of it. */
  readonly attachments = new Map<string, Record<string, any>>();
  readonly content = new Map<string, Buffer>();
  readonly fetches: string[] = [];
  /** What it knows of conversations, and what it was asked to change. */
  readonly conversations = new Map<string, Record<string, any>>();
  readonly changes: Changed[] = [];
  readonly acted: Acted[] = [];
  /** Everything that it was asked to do to someone else's device, also what it refused. */
  readonly requests: Array<{ type: string; guid: string; do?: string }> = [];
  /** An earlier bridge does not say what it can do to a message, and cannot. */
  acts: string[] | undefined = ["react", "reply", "edit", "unsend", "delivery", "read.receipts", "read.mark", "typing", "typing.send"];
  /** What it has heard of messages, and what it was told to say to other people of the account's reading and typing. */
  readonly receipts = new Map<string, Record<string, unknown>>();
  readonly hints: Array<Record<string, unknown>> = [];
  onHint: (hint: Record<string, any>) => Answer | Promise<Answer> = (hint) => ({ ok: true, value: { state: hint["type"] === "read" ? "dispatched" : "accepted", at: 1_760_000_000_000 } });
  readonly asked: Array<Record<string, any>> = [];
  readonly outcomes = new Map<string, "accepted" | "rejected" | "unconfirmed">();
  readonly sending = new Set<string>();
  readonly inbox = new Map<number, Record<string, unknown>>();
  readonly acknowledged: number[] = [];
  protocol = "appport.imessage-bridge/1";
  connected = true;
  registrationNeeded = false;
  reachable = (_handle: string) => true;
  onSend: (guid: string) => Answer | Promise<Answer> = () => ({ ok: true, value: {} });
  onFetch: (id: string) => Answer | undefined | Promise<Answer | undefined> = () => undefined;
  onAct: (act: Acted) => Answer = () => ({ ok: true, value: {} });
  onChange: (change: Changed) => Answer = () => ({ ok: true, value: {} });
  readonly #takes = new Set<string>();
  #server: Server | undefined;
  #client: Socket | undefined;
  #seq = 0;
  #typed = 0;

  constructor(readonly account = "mailto:me@example.test") {}

  async up(): Promise<this> {
    mkdirSync(this.files, { recursive: true, mode: 0o700 });
    this.#server = createServer((socket) => {
      this.#client = socket;
      this.#takes.clear();
      socket.on("error", () => undefined);
      this.#say(this.#status("hello"));
      for (const [seq, event] of this.inbox) if (!ASKED_FOR[String(event["kind"])]) this.#say({ type: "event", seq, event });
      createInterface({ input: socket }).on("line", (line) => void this.#heard(JSON.parse(line)));
    });
    await new Promise<void>((resolve) => this.#server!.listen(this.socket, resolve));
    return this;
  }
  async down(): Promise<void> {
    this.#client?.destroy();
    await new Promise((resolve) => (this.#server ? this.#server.close(resolve) : resolve(null)));
  }
  async leave(): Promise<void> { await this.down(); rmSync(this.dir, { recursive: true, force: true }); }

  say(): void { this.#say(this.#status("status")); }
  arrives(event: Record<string, unknown>): void {
    const kept = { at: 1_760_000_000_000, key: `100:${String(event["guid"])}:aa`, sender: "tel:+15550100", ...event };
    this.inbox.set((this.#seq += 1), kept);
    const kind = (event as { kind: string }).kind;
    if (!ASKED_FOR[kind] || this.#takes.has(ASKED_FOR[kind])) this.#say({ type: "event", seq: this.#seq, event: kept });
  }
  /** A message with attachments: as with the real bridge, the message is told first. */
  messageWith(guid: string, text: string, files: Array<{ name: string; mimeType?: string | null; content: Buffer; size?: number; voice?: boolean }>): string[] {
    const made = files.map((f, i) => {
      const id = createHash("sha256").update(`${guid}:${i}`).digest("hex").slice(0, 32);
      this.content.set(id, f.content);
      this.attachments.set(id, { id, guid, sender: "tel:+15550100", participants: [this.account, "tel:+15550100"], group: null, groupName: null, at: 1_760_000_000_000, name: f.name, mimeType: f.mimeType ?? null, size: f.size ?? f.content.length, uti: "public.data", width: null, height: null, voice: f.voice ?? false, sticker: false, note: null, offers: 1 });
      return { id, name: f.name, mimeType: f.mimeType ?? null, size: f.size ?? f.content.length };
    });
    this.message(guid, text, { attachments: made });
    for (const { id } of made) this.#offer(id);
    return made.map((m) => m.id);
  }
  #offer(id: string): void {
    const { note, ...told } = this.attachments.get(id)!;
    void note;
    this.arrives({ kind: "attachment", ...told, key: `attachment:${id}:${told["offers"]}` });
  }
  /** A conversation that the bridge has seen. */
  knows(id: string, participants: string[], more: Record<string, unknown> = {}): Record<string, any> {
    const direct = !id.startsWith("group:");
    const c = { id, direct, group: direct ? null : id.slice(6), participants: [...participants].sort(), member: true, name: null, photo: false, version: 0, first: 1_755_000_000_000, changed: 1_755_000_000_000, last: 1_760_000_000_000, ...more };
    this.conversations.set(id, c);
    return c;
  }
  /** Something new about one. */
  news(what: string, conversation: Record<string, any>, more: Record<string, unknown> = {}): void {
    this.arrives({ kind: "conversation", what, conversation: { ...conversation }, source: "change", by: "tel:+15550100", key: `190:${this.#seq}:aa`, ...more });
  }
  /** Tells one again that waits, without what was taken back. */
  redacts(seq: number, more: Record<string, unknown>): void {
    const event = { ...this.inbox.get(seq)!, ...more };
    this.inbox.set(seq, event);
    this.#say({ type: "event", seq, event });
  }
  /** Someone types, or stops: told to a client that asked for it and is there, and not kept. */
  types(sender: string, typing = true, more: Record<string, unknown> = {}): void {
    const conversation = { id: sender, direct: true, group: null, participants: [sender], member: true, name: null };
    if (this.#takes.has("presence")) this.#say({ type: "typing", guid: `T${(this.#typed += 1)}`, conversation, sender, typing, at: Date.now(), ...more });
  }
  leftFiles(): string[] { return readdirSync(this.files); }
  message(guid: string, text: string, more: Record<string, unknown> = {}): void {
    this.arrives({ kind: "message", guid, text, participants: [this.account, "tel:+15550100"], group: null, groupName: null, subject: null, replyTo: null, app: null, link: null, attachments: [], ...more });
  }

  #status(type: string) { return { type, protocol: this.protocol, bridge: "fake", account: this.account, connected: this.connected, registrationExpiresAt: 1_800_000_000_000, registrationNeeded: this.registrationNeeded, files: "bridge.files", ...(this.acts ? { acts: this.acts } : {}) }; }
  #say(line: unknown): void { if (this.#client && !this.#client.destroyed) this.#client.write(`${JSON.stringify(line)}\n`); }
  async #heard(said: any): Promise<void> {
    const answer = (a: Answer) => { if (a === "vanish") void this.down(); else if (a !== "silence") this.#say({ type: "result", call: said.call, ...a }); };
    if (["send", "act", "change"].includes(said.type)) this.requests.push(said);
    if (said.type === "ack") { this.inbox.delete(said.seq); this.acknowledged.push(said.seq); }
    if (said.type === "resolve") answer({ ok: true, value: said.handles.map((handle: string) => ({ handle, devices: this.reachable(handle) ? 2 : 0 })) });
    if (said.type === "outcome") { const state = this.outcomes.get(said.guid); answer(this.sending.has(said.guid) ? { ok: false, error: { code: "in_progress", message: "being sent" } } : state ? { ok: true, value: { guid: said.guid, state } } : { ok: false, error: { code: "unknown_message", message: "not sent" } }); }
    if (said.type === "attachments" || said.type === "conversations" || said.type === "interactions") {
      this.#takes.add(said.type);
      for (const [seq, event] of this.inbox) if (ASKED_FOR[String(event["kind"])] === said.type) this.#say({ type: "event", seq, event });
    }
    if (said.type === "presence") this.#takes.add(said.type);
    if (said.type === "receipts") { const value = this.receipts.get(said.guid); return answer(value ? { ok: true, value } : { ok: false, error: { code: "unknown_message", message: "none" } }); }
    if (said.type === "read" || said.type === "typing") { this.hints.push(said); return answer(await this.onHint(said)); }
    const unknown: Answer = { ok: false, error: { code: "unknown_conversation", message: "none" } };
    if (said.type === "list") {
      this.asked.push(said);
      const all = [...this.conversations.values()].filter((c) => (!said.kind || (said.kind === "direct") === c["direct"]) && (!said.participant || c["participants"].includes(said.participant)));
      const from = Number(said.after ?? 0);
      return answer({ ok: true, value: { items: all.slice(from, from + said.limit), next: all.length > from + said.limit ? String(from + said.limit) : null, since: 1_750_000_000_000 } });
    }
    if (said.type === "conversation") { const c = this.conversations.get(said.id); return answer(c ? { ok: true, value: c } : unknown); }
    if (said.type === "act") {
      const c = this.conversations.get(said.conversation);
      const value = () => ({ guid: said.guid, to: c!["participants"], group: c!["group"] ?? "GID", name: c!["name"], direct: c!["direct"], at: 1_760_000_000_000, state: "accepted" });
      const before = this.outcomes.get(said.guid);
      if (before) return answer(before === "accepted" ? { ok: true, value: value() } : { ok: false, error: { code: before, message: "as before" } });
      if (!c) return answer(unknown);
      const result = this.onAct(said);
      if (typeof result === "object" && !result.ok) return answer(result);
      this.acted.push(said);
      this.outcomes.set(said.guid, typeof result === "string" ? "unconfirmed" : "accepted");
      return answer(typeof result === "string" ? result : { ok: true, value: value() });
    }
    if (said.type === "change") {
      const before = this.outcomes.get(said.guid);
      const c = this.conversations.get(said.group);
      if (before) return answer(before === "accepted" ? { ok: true, value: { guid: said.guid, to: c!["participants"], group: c!["group"], name: c!["name"], direct: false, at: 1_760_000_000_000, state: before } } : { ok: false, error: { code: before, message: "as before" } });
      const result = this.onChange(said);
      if (typeof result === "object" && !result.ok) return answer(result);
      this.changes.push({ guid: said.guid, group: said.group, from: said.from, to: said.to });
      this.outcomes.set(said.guid, typeof result === "string" ? "unconfirmed" : "accepted");
      if (typeof result === "string") return answer(result);
      Object.assign(c!, { participants: said.to, version: c!["version"] + 1 });
      return answer({ ok: true, value: { guid: said.guid, to: said.to, group: c!["group"], name: c!["name"], direct: false, at: 1_760_000_000_000, state: "accepted" } });
    }
    const kept = this.attachments.get(said.id);
    if (["attachment", "note", "offer", "fetch"].includes(said.type) && !kept) return answer({ ok: false, error: { code: "unknown_attachment", message: "none" } });
    if (said.type === "attachment") answer({ ok: true, value: kept });
    if (said.type === "note") {
      kept!["note"] = said.note;
      if (said.release) rmSync(join(this.files, said.id), { force: true });
      answer({ ok: true, value: kept });
    }
    if (said.type === "offer") {
      for (const [seq, e] of this.inbox) if (e["kind"] === "attachment" && e["id"] === said.id) this.inbox.delete(seq);
      Object.assign(kept!, { note: null, offers: kept!["offers"] + 1 });
      this.#offer(said.id);
      answer({ ok: true, value: kept });
    }
    if (said.type === "fetch") {
      this.fetches.push(said.id);
      const instead = await this.onFetch(said.id);
      if (instead) return answer(instead);
      const content = this.content.get(said.id)!;
      if (content.length > said.max) return answer({ ok: false, error: { code: "too_large", message: "too large" } });
      const path = join(this.files, said.id);
      if (!existsSync(path)) writeFileSync(path, content, { mode: 0o600 });
      kept!["sha256"] = createHash("sha256").update(content).digest("hex");
      answer({ ok: true, value: { file: said.id, size: content.length, sha256: kept!["sha256"] } });
    }
    if (said.type === "send") {
      if (said.attachments) for (const a of said.attachments) a.content = readFileSync(join(this.files, a.file));
      const result = await this.onSend(said.guid);
      if (typeof result === "string" || result.ok || result.error["code"] === "unconfirmed") this.sends.push(said);
      const c = this.conversations.get(said.group);
      const to = c?.["participants"] ?? said.to;
      answer(typeof result === "object" && result.ok ? { ok: true, value: { guid: said.guid, to, group: c?.["group"] ?? "GROUP-1", name: c?.["name"] ?? said.name ?? null, direct: !c && to.length < 2, at: 1_760_000_000_000, state: "accepted" } } : result);
    }
  }
}
