/** Stands in for the bridge process: the same protocol, no Apple and no iMessage. The real one is tested in bridges/imessage/e2e. */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Answer = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> } | "silence" | "vanish";

export class FakeBridge {
  readonly dir = mkdtempSync(join(tmpdir(), "imessage-bridge-"));
  readonly socket = join(this.dir, "bridge.sock");
  readonly sends: Array<{ guid: string; to: string[]; text: string }> = [];
  readonly outcomes = new Map<string, "accepted" | "rejected" | "unconfirmed">();
  readonly inbox = new Map<number, Record<string, unknown>>();
  readonly acknowledged: number[] = [];
  protocol = "appport.imessage-bridge/1";
  connected = true;
  registrationNeeded = false;
  reachable = (_handle: string) => true;
  onSend: (guid: string) => Answer = () => ({ ok: true, value: {} });
  #server: Server | undefined;
  #client: Socket | undefined;
  #seq = 0;

  constructor(readonly account = "mailto:me@example.test") {}

  async up(): Promise<this> {
    this.#server = createServer((socket) => {
      this.#client = socket;
      socket.on("error", () => undefined);
      this.#say(this.#status("hello"));
      for (const [seq, event] of this.inbox) this.#say({ type: "event", seq, event });
      createInterface({ input: socket }).on("line", (line) => this.#heard(JSON.parse(line)));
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
    this.#say({ type: "event", seq: this.#seq, event: kept });
  }
  message(guid: string, text: string, more: Record<string, unknown> = {}): void {
    this.arrives({ kind: "message", guid, text, participants: [this.account, "tel:+15550100"], group: null, groupName: null, subject: null, replyTo: null, app: null, link: null, attachments: [], ...more });
  }

  #status(type: string) { return { type, protocol: this.protocol, bridge: "fake", account: this.account, connected: this.connected, registrationExpiresAt: 1_800_000_000_000, registrationNeeded: this.registrationNeeded }; }
  #say(line: unknown): void { if (this.#client && !this.#client.destroyed) this.#client.write(`${JSON.stringify(line)}\n`); }
  #heard(said: any): void {
    const answer = (a: Answer) => { if (a === "vanish") void this.down(); else if (a !== "silence") this.#say({ type: "result", call: said.call, ...a }); };
    if (said.type === "ack") { this.inbox.delete(said.seq); this.acknowledged.push(said.seq); }
    if (said.type === "resolve") answer({ ok: true, value: said.handles.map((handle: string) => ({ handle, devices: this.reachable(handle) ? 2 : 0 })) });
    if (said.type === "outcome") { const state = this.outcomes.get(said.guid); answer(state ? { ok: true, value: { guid: said.guid, state } } : { ok: false, error: { code: "unknown_message", message: "not sent" } }); }
    if (said.type === "send") {
      const result = this.onSend(said.guid);
      if (typeof result === "string" || result.ok || result.error["code"] === "unconfirmed") this.sends.push(said);
      answer(typeof result === "object" && result.ok ? { ok: true, value: { guid: said.guid, to: said.to, group: "GROUP-1", at: 1_760_000_000_000, state: "accepted" } } : result);
    }
  }
}
