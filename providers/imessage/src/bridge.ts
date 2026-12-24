/** The client of one bridge process: JSON lines on a local socket, protocol `appport.imessage-bridge/1` (bridges/imessage/README.md). */
import { createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";

export const BRIDGE_PROTOCOL = "appport.imessage-bridge/1";
const CALL_WAIT_MS = 80_000;
const RETRY_MS = 1_000;

export interface BridgeStatus {
  readonly protocol: string;
  readonly account: string;
  readonly connected: boolean;
  readonly registrationExpiresAt: number | null;
  readonly registrationNeeded: boolean;
  /** The directory beside the socket in which files change hands. */
  readonly files?: string;
  /** What it can do besides sending and receiving. An earlier bridge does not say, and cannot. */
  readonly acts?: readonly string[];
}
/** An event as the bridge kept it. `key` names it for good, `seq` in the bridge's own inbox. */
export interface BridgeEvent {
  readonly kind: "message" | "delivered" | "read" | "other" | "unreadable" | "attachment" | "conversation" | "reaction" | "edit" | "unsend";
  readonly key: string;
  readonly at: number | null;
  readonly guid: string;
  readonly [field: string]: any;
}
export interface BridgeError { readonly code: string; readonly message: string; readonly [field: string]: unknown }
export type BridgeResult = { readonly ok: true; readonly value: any } | { readonly ok: false; readonly error: BridgeError };

/** Someone types, or stops. Said once, to whoever is there. */
export interface BridgeTyping { readonly guid: string; readonly conversation: any; readonly sender: string; readonly typing: boolean; readonly at: number | null }

export interface BridgeSink {
  event(seq: number, event: BridgeEvent): void;
  typing(typing: BridgeTyping): void;
  /** Nothing is heard from Apple any more, through this bridge or at all. */
  away(): void;
  log(level: "info" | "warn", message: string): void;
}

export class Bridge {
  readonly #path: string;
  readonly #sink: BridgeSink;
  readonly #calls = new Map<string, (result: BridgeResult) => void>();
  #socket: Socket | undefined;
  #status: BridgeStatus | undefined;
  #next = 0;
  #complaint = "";
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  /** With `attachments` it is also told of those. A client has to ask for them, as for the others that came later. */
  constructor(path: string, sink: BridgeSink, private readonly attachments = false) {
    this.#path = path;
    this.#sink = sink;
  }

  /** What the bridge last said of itself; undefined while there is none to talk to. */
  get status(): BridgeStatus | undefined { return this.#status; }

  start(): void {
    const socket = createConnection(this.#path);
    this.#socket = socket;
    createInterface({ input: socket }).on("line", (line) => this.#line(line)).on("error", () => undefined);
    socket.on("error", (error) => this.#complain(`no bridge at ${this.#path}: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
    socket.on("close", () => {
      if (this.#status) this.#complain("the bridge went away");
      this.#status = undefined;
      this.#sink.away();
      // It may have acted on what it was asked; it keeps a record to ask later.
      for (const answer of [...this.#calls.values()]) answer({ ok: false, error: { code: "gone", message: "the bridge went away before it answered" } });
      if (this.#closed) return;
      this.#timer = setTimeout(() => this.start(), RETRY_MS);
      this.#timer.unref();
    });
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#socket?.destroy();
  }

  call(request: { readonly type: string; readonly [field: string]: unknown }, waitMs = CALL_WAIT_MS): Promise<BridgeResult> {
    if (!this.#status) return Promise.resolve({ ok: false, error: { code: "no_bridge", message: "the bridge is not running" } });
    const call = `c${(this.#next += 1)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => done({ ok: false, error: { code: "gone", message: "the bridge did not answer" } }), waitMs);
      const done = (result: BridgeResult) => { clearTimeout(timer); this.#calls.delete(call); resolve(result); };
      this.#calls.set(call, done);
      this.#socket!.write(`${JSON.stringify({ ...request, call })}\n`);
    });
  }

  /** The application has stored it: the bridge may forget it. */
  acknowledge(seq: number): void {
    if (this.#status) this.#socket!.write(`${JSON.stringify({ type: "ack", seq })}\n`);
  }

  #line(line: string): void {
    let said: any;
    try { said = JSON.parse(line); } catch { return; }
    if (said.type === "hello" && said.protocol !== BRIDGE_PROTOCOL) {
      this.#complain(`the bridge speaks ${String(said.protocol)}, and this provider ${BRIDGE_PROTOCOL}`);
      this.#socket!.destroy();
    } else if (said.type === "hello" || said.type === "status") {
      const before = this.#status;
      this.#status = said;
      if (before?.connected !== said.connected) this.#sink.log(said.connected ? "info" : "warn", said.connected ? "connected to Apple" : "not connected to Apple");
      if (said.registrationNeeded && !before?.registrationNeeded) this.#sink.log("warn", "Apple wants the device registered again");
      this.#complaint = "";
      if (!said.connected) this.#sink.away();
      if (said.type === "hello") for (const type of [...(this.attachments ? ["attachments"] : []), "conversations", ...(said.acts ? ["interactions"] : []), ...(said.acts?.includes("typing") ? ["presence"] : [])]) this.#socket!.write(`${JSON.stringify({ type })}\n`);
    } else if (!this.#status) {
      return;
    } else if (said.type === "result") this.#calls.get(said.call)?.(said);
    else if (said.type === "event") this.#sink.event(said.seq, said.event);
    else if (said.type === "typing") this.#sink.typing(said);
  }

  /** Each reason once, not once a second. */
  #complain(reason: string): void {
    if (reason !== this.#complaint) this.#sink.log("warn", reason);
    this.#complaint = reason;
  }
}
