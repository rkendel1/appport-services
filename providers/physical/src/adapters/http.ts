/**
 * Devices and gateways with an HTTP API: their state is polled, commands are posted, and their events come to the host
 * through `physical.events.submit`. Only the configured origin is ever contacted, and redirects are not followed.
 */
import { connectionUrl, type CompiledCapability, type CompiledResource, type ConnectionConfiguration } from "../config.js";
import { deviceReplySchema, type DeviceCommand, type DeviceReply } from "../contract.js";
import { MAX_MESSAGE_BYTES, NotSent, parseJson, type Adapter, type Sink } from "./adapter.js";

const POLL_TIMEOUT_MS = 10_000;
const DISCOVERY_EVERY_MS = 60_000;
/** Failures from before a connection existed: nothing was sent. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"]);

export interface HttpOptions {
  readonly name: string;
  readonly config: ConnectionConfiguration;
  /** The Authorization header's value. */
  readonly credential: string | null;
  readonly resources: readonly CompiledResource[];
  readonly sink: Sink;
}

export class HttpAdapter implements Adapter {
  readonly #o: HttpOptions;
  readonly #base: string;
  readonly #stop = new AbortController();
  readonly #loops: Promise<void>[] = [];

  constructor(options: HttpOptions) {
    this.#o = options;
    const url = connectionUrl(options.name, options.config);
    this.#base = url.origin + url.pathname.replace(/\/+$/, "");
  }

  start(): void {
    const every = (this.#o.config.pollSeconds ?? 10) * 1000;
    for (const r of this.#o.resources) if (r.config.state) this.#loops.push(this.#loop(every, () => this.#poll(r)));
    if (this.#o.config.discovery) this.#loops.push(this.#loop(DISCOVERY_EVERY_MS, () => this.#discover(this.#o.config.discovery!)));
    // Nothing is polled, so nothing says the gateway is away until it is asked for something.
    if (!this.#loops.length) this.#o.sink.connected();
  }

  /** One request at a time per loop: a slow gateway is asked less often, not more. */
  async #loop(everyMs: number, task: () => Promise<void>): Promise<void> {
    while (!this.#stop.signal.aborted) {
      await task().catch(() => undefined);
      if (this.#stop.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, everyMs);
        const signal = this.#stop.signal;
        function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  async #request(path: string, init: { method: string; body?: string; headers?: Record<string, string>; signal: AbortSignal }): Promise<{ status: number; body: Uint8Array }> {
    const response = await fetch(this.#base + path, {
      method: init.method,
      redirect: "manual",
      headers: { accept: "application/json", ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(this.#o.credential ? { authorization: this.#o.credential } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: init.signal
    });
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      length += chunk.length;
      if (length > MAX_MESSAGE_BYTES) throw new Error("the answer is too large");
      chunks.push(chunk);
    }
    return { status: response.status, body: Buffer.concat(chunks) };
  }

  async #poll(resource: CompiledResource): Promise<void> {
    const source = resource.config.state!;
    let answer;
    try {
      answer = await this.#request(source, { method: "GET", signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) });
    } catch (error) {
      if (this.#stop.signal.aborted) return;
      // Slow for one resource is that resource's trouble; unreachable is everyone's on this connection.
      if (NEVER_CONNECTED.has(reasonOf(error))) this.#o.sink.disconnected(`the gateway cannot be reached (${reasonOf(error)})`);
      else this.#o.sink.answered(source, false, `the gateway did not answer for it (${reasonOf(error)})`);
      return;
    }
    if (this.#stop.signal.aborted) return;
    // Nothing is known of any resource behind it.
    if (answer.status === 401) return this.#o.sink.disconnected("the gateway refused this credential");
    this.#o.sink.connected();
    if (answer.status === 200) {
      this.#o.sink.answered(source, true);
      this.#o.sink.message({ source, body: answer.body });
    } else this.#o.sink.answered(source, false, answer.status === 403 ? "the gateway does not allow this credential to read it" : `the gateway answers ${answer.status} for it`);
  }

  async #discover(path: string): Promise<void> {
    const { status, body } = await this.#request(path, { method: "GET", signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) });
    const found = parseJson(body);
    if (status !== 200 || !Array.isArray(found)) return;
    const seenAt = new Date().toISOString();
    this.#o.sink.candidates(found.filter((d) => typeof d === "object" && d !== null && !Array.isArray(d)).slice(0, 500).map((description) => ({ source: path, description, seenAt })));
  }

  async send(_resource: CompiledResource, capability: CompiledCapability, command: DeviceCommand, signal: AbortSignal): Promise<DeviceReply | null> {
    let answer;
    try {
      // The same id on a repeat, as a header too, so a gateway can recognize one.
      answer = await this.#request(capability.config.target, { method: "POST", body: JSON.stringify(capability.confirms ? command : command.input), headers: { "idempotency-key": command.id }, signal });
    } catch (error) {
      if (NEVER_CONNECTED.has(reasonOf(error))) throw new NotSent(`the gateway cannot be reached (${reasonOf(error)})`);
      throw new Error(`the gateway did not answer (${reasonOf(error)})`);
    }
    if (answer.status >= 300 && answer.status < 500 && answer.status !== 408) throw new NotSent(`the gateway refused the command (${answer.status})`, answer.status === 429);
    if (answer.status >= 300) throw new Error(`the gateway failed while handling the command (${answer.status})`);
    if (!capability.confirms) return null;
    const reply = deviceReplySchema.validate(parseJson(answer.body));
    if (!reply.ok || reply.value.id !== command.id) throw new Error("the gateway's answer is not a reply to this command");
    return reply.value;
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await Promise.all(this.#loops);
  }
}

/** A short code, never the message: undici's can carry the URL. */
function reasonOf(error: unknown): string {
  const e = error as { name?: string; code?: string; cause?: { code?: string } };
  return e?.cause?.code ?? (typeof e?.code === "string" ? e.code : undefined) ?? (e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : "connection error");
}
