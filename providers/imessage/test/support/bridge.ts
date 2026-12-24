/** Stands in for the bridge process: the same protocol, no Apple and no iMessage. The real one is tested in bridges/imessage/e2e. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface Sent { guid: string; to: string[]; text: string; attachments?: Array<{ name: string; mimeType: string; size: number; sha256: string; content: Buffer }> }
type Answer = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> } | "silence" | "vanish";

export class FakeBridge {
  readonly dir = mkdtempSync(join(tmpdir(), "imessage-bridge-"));
  readonly socket = join(this.dir, "bridge.sock");
  readonly files = join(this.dir, "bridge.files");
  readonly sends: Sent[] = [];
  /** What the bridge keeps of an attachment, and what Apple would have of it. */
  readonly attachments = new Map<string, Record<string, any>>();
  readonly content = new Map<string, Buffer>();
  readonly fetches: string[] = [];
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
  #takes = false;
  #server: Server | undefined;
  #client: Socket | undefined;
  #seq = 0;

  constructor(readonly account = "mailto:me@example.test") {}

  async up(): Promise<this> {
    mkdirSync(this.files, { recursive: true, mode: 0o700 });
    this.#server = createServer((socket) => {
      this.#client = socket;
      this.#takes = false;
      socket.on("error", () => undefined);
      this.#say(this.#status("hello"));
      for (const [seq, event] of this.inbox) if (event["kind"] !== "attachment") this.#say({ type: "event", seq, event });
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
    if (kept["kind" as keyof typeof kept] !== "attachment" || this.#takes) this.#say({ type: "event", seq: this.#seq, event: kept });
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
  leftFiles(): string[] { return readdirSync(this.files); }
  message(guid: string, text: string, more: Record<string, unknown> = {}): void {
    this.arrives({ kind: "message", guid, text, participants: [this.account, "tel:+15550100"], group: null, groupName: null, subject: null, replyTo: null, app: null, link: null, attachments: [], ...more });
  }

  #status(type: string) { return { type, protocol: this.protocol, bridge: "fake", account: this.account, connected: this.connected, registrationExpiresAt: 1_800_000_000_000, registrationNeeded: this.registrationNeeded, files: "bridge.files" }; }
  #say(line: unknown): void { if (this.#client && !this.#client.destroyed) this.#client.write(`${JSON.stringify(line)}\n`); }
  async #heard(said: any): Promise<void> {
    const answer = (a: Answer) => { if (a === "vanish") void this.down(); else if (a !== "silence") this.#say({ type: "result", call: said.call, ...a }); };
    if (said.type === "ack") { this.inbox.delete(said.seq); this.acknowledged.push(said.seq); }
    if (said.type === "resolve") answer({ ok: true, value: said.handles.map((handle: string) => ({ handle, devices: this.reachable(handle) ? 2 : 0 })) });
    if (said.type === "outcome") { const state = this.outcomes.get(said.guid); answer(this.sending.has(said.guid) ? { ok: false, error: { code: "in_progress", message: "being sent" } } : state ? { ok: true, value: { guid: said.guid, state } } : { ok: false, error: { code: "unknown_message", message: "not sent" } }); }
    if (said.type === "attachments") {
      this.#takes = true;
      for (const [seq, event] of this.inbox) if (event["kind"] === "attachment") this.#say({ type: "event", seq, event });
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
      answer(typeof result === "object" && result.ok ? { ok: true, value: { guid: said.guid, to: said.to, group: "GROUP-1", at: 1_760_000_000_000, state: "accepted" } } : result);
    }
  }
}
