/**
 * MQTT 5 with a durable session. Written on `mqtt-packet` rather than a client library because an event must be
 * acknowledged to the broker only once the application has stored it: the libraries acknowledge on receipt, or stop
 * reading altogether until a message is handled. Here the broker keeps what is unacknowledged and sends it again after a
 * crash, and the session's receive maximum stops it sending more than the application is taking.
 */
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import mqtt, { type Packet } from "mqtt-packet";
import { connectionUrl, topicMatches, type CompiledCapability, type CompiledResource, type ConnectionConfiguration } from "../config.js";
import type { DeviceCommand } from "../contract.js";
import { MAX_MESSAGE_BYTES, NotSent, parseJson, type Adapter, type Candidate, type Sink } from "./adapter.js";

const KEEPALIVE_SECONDS = 30;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_CANDIDATES = 500;
const NO_MATCHING_SUBSCRIBERS = 0x10;

export interface MqttOptions {
  readonly name: string;
  readonly config: ConnectionConfiguration;
  /** `username:password` */
  readonly credential: string | null;
  readonly resources: readonly CompiledResource[];
  readonly receiveMaximum: number;
  readonly sink: Sink;
}

export class MqttAdapter implements Adapter {
  readonly #o: MqttOptions;
  readonly #url: URL;
  readonly #topics = new Map<string, { qos: 0 | 1; retainHandling: 0 | 2 }>();
  readonly #candidates = new Map<string, Candidate>();
  readonly #awaiting = new Map<number, { resolve: (reasonCode: number) => void; reject: (error: Error) => void }>();
  #socket: Socket | null = null;
  #ready = false;
  #closed = false;
  #attempts = 0;
  #packetId = 0;
  #lastSent = 0;
  #lastHeard = 0;
  #keepaliveMs = KEEPALIVE_SECONDS * 1000;
  #retry: NodeJS.Timeout | undefined;
  #tick: NodeJS.Timeout | undefined;

  constructor(options: MqttOptions) {
    this.#o = options;
    this.#url = connectionUrl(options.name, options.config);
    for (const { config: r } of options.resources) {
      // State is a last value: QoS 0 keeps it out of the receive window, so unread events never hold it up.
      if (r.state) this.#topics.set(r.state, { qos: 0, retainHandling: 0 });
      if (r.availability) this.#topics.set(r.availability.source, { qos: 0, retainHandling: 0 });
      if (r.replies) this.#topics.set(r.replies, { qos: 1, retainHandling: 2 });
      for (const e of Object.values(r.events ?? {})) this.#topics.set(e.source!, { qos: 1, retainHandling: 2 });
    }
  }

  start(): void {
    this.#open();
    this.#tick = setInterval(() => this.#keepalive(), 1000);
    this.#tick.unref();
  }

  #open(): void {
    if (this.#closed) return;
    const secure = this.#url.protocol === "mqtts:";
    const host = this.#url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(this.#url.port) || (secure ? 8883 : 1883);
    const socket = secure
      ? connectTls({ host, port, ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }), ...(this.#o.config.ca ? { ca: this.#o.config.ca } : {}) })
      : connectTcp({ host, port });
    this.#socket = socket;
    this.#lastHeard = Date.now();
    let reason = "connection closed";
    const parser = mqtt.parser({ protocolVersion: 5 });
    parser.on("packet", (packet: Packet) => {
      if (this.#socket !== socket) return;
      const refused = this.#received(packet, socket);
      if (refused) { reason = refused; socket.destroy(); }
    });
    parser.on("error", () => { reason = "the broker sent something that is not MQTT 5"; socket.destroy(); });
    socket.setNoDelay(true);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => { if (!this.#ready) { reason = "the broker did not answer"; socket.destroy(); } });
    socket.on("data", (chunk: Buffer) => { this.#lastHeard = Date.now(); parser.parse(chunk); });
    socket.on("error", (error: NodeJS.ErrnoException) => { reason = `cannot reach the broker (${error.code ?? "connection error"})`; });
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#ready = false;
      for (const waiting of this.#awaiting.values()) waiting.reject(new Error("the connection to the broker was lost before it confirmed"));
      this.#awaiting.clear();
      if (this.#closed) return;
      this.#o.sink.disconnected(reason);
      const wait = Math.min(MAX_BACKOFF_MS, 250 * 2 ** Math.min(this.#attempts++, 7));
      this.#retry = setTimeout(() => this.#open(), wait / 2 + Math.random() * wait / 2);
    });
    socket.once(secure ? "secureConnect" : "connect", () => {
      const [username, ...password] = (this.#o.credential ?? "").split(":");
      this.#write({
        cmd: "connect", protocolId: "MQTT", protocolVersion: 5, clientId: this.#o.config.clientId!, clean: false, keepalive: KEEPALIVE_SECONDS,
        ...(this.#o.credential ? { username: username!, password: Buffer.from(password.join(":")) } : {}),
        properties: { sessionExpiryInterval: this.#o.config.sessionExpirySeconds ?? 86_400, receiveMaximum: Math.min(65_535, this.#o.receiveMaximum), maximumPacketSize: MAX_MESSAGE_BYTES }
      } as Packet);
    });
  }

  #write(packet: Packet): void {
    if (!this.#socket || this.#socket.destroyed) return;
    this.#lastSent = Date.now();
    this.#socket.write(mqtt.generate(packet, { protocolVersion: 5 }));
  }

  /** Handles one packet; answers why the connection must end, if it must. */
  #received(packet: Packet, socket: Socket): string | void {
    switch (packet.cmd) {
      case "connack": {
        if (packet.reasonCode) return [0x86, 0x87].includes(packet.reasonCode) ? "the broker refused this credential" : `the broker refused the connection (reason ${packet.reasonCode})`;
        if (packet.properties?.serverKeepAlive) this.#keepaliveMs = packet.properties.serverKeepAlive * 1000;
        // Not "retain as published": the flag then says only that this was stored before we subscribed. Devices commonly
        // publish every live reading retained.
        const subscriptions = [...this.#topics].map(([topic, t]) => ({ topic, qos: t.qos, nl: false, rap: false, rh: t.retainHandling }));
        if (this.#o.config.discovery) subscriptions.push({ topic: this.#o.config.discovery, qos: 0, nl: false, rap: false, rh: 0 });
        if (!subscriptions.length) { this.#up(); return; }
        this.#write({ cmd: "subscribe", messageId: this.#nextId(), subscriptions } as Packet);
        return;
      }
      case "suback": {
        const refused = (packet.granted as number[]).filter((code) => code >= 0x80).length;
        // Going on without a subscription would look healthy and hear nothing.
        if (refused) return `the broker refused ${refused} of the configured subscriptions`;
        this.#up();
        return;
      }
      case "puback": {
        const waiting = this.#awaiting.get(packet.messageId!);
        this.#awaiting.delete(packet.messageId!);
        waiting?.resolve(packet.reasonCode ?? 0);
        return;
      }
      case "disconnect": return `the broker ended the connection (reason ${packet.reasonCode ?? 0})`;
      case "publish": {
        const acknowledge = () => {
          if (this.#socket !== socket || socket.destroyed) return false;
          if (packet.qos === 1) this.#write({ cmd: "puback", messageId: packet.messageId!, reasonCode: 0 } as Packet);
          return true;
        };
        const body = Buffer.isBuffer(packet.payload) ? packet.payload : Buffer.from(packet.payload);
        if (this.#topics.has(packet.topic)) {
          this.#o.sink.message({ source: packet.topic, body, retained: packet.retain, duplicate: packet.dup, ...(packet.qos ? { acknowledge } : {}) });
          return;
        }
        acknowledge();
        if (this.#o.config.discovery && topicMatches(this.#o.config.discovery, packet.topic)) this.#discovered(packet.topic, body);
        // The durable session still holds a subscription this configuration no longer has.
        else this.#write({ cmd: "unsubscribe", messageId: this.#nextId(), unsubscriptions: [packet.topic] } as Packet);
      }
    }
  }

  #up(): void {
    this.#ready = true;
    this.#attempts = 0;
    this.#o.sink.connected();
  }

  #discovered(source: string, body: Buffer): void {
    const description = parseJson(body);
    if (body.length === 0) this.#candidates.delete(source);
    else if (typeof description === "object" && description !== null && !Array.isArray(description) && (this.#candidates.has(source) || this.#candidates.size < MAX_CANDIDATES)) {
      this.#candidates.set(source, { source, description: description as Record<string, unknown>, seenAt: new Date().toISOString() });
    } else return;
    this.#o.sink.candidates([...this.#candidates.values()]);
  }

  #nextId(): number {
    do this.#packetId = (this.#packetId % 65_535) + 1; while (this.#awaiting.has(this.#packetId));
    return this.#packetId;
  }

  #keepalive(): void {
    if (!this.#socket || !this.#ready) return;
    const now = Date.now();
    if (now - this.#lastHeard > this.#keepaliveMs * 1.5) this.#socket.destroy();
    else if (now - Math.min(this.#lastSent, this.#lastHeard) > this.#keepaliveMs / 2) this.#write({ cmd: "pingreq" } as Packet);
  }

  async send(_resource: CompiledResource, capability: CompiledCapability, command: DeviceCommand, signal: AbortSignal): Promise<null> {
    if (!this.#ready) throw new NotSent("the connection to the broker is down");
    const messageId = this.#nextId();
    // Never resent by this client after a reconnection: a command nobody is waiting for any more must not take effect.
    const code = await new Promise<number>((resolve, reject) => {
      const settle = <T>(end: (value: T) => void) => (value: T) => { signal.removeEventListener("abort", aborted); this.#awaiting.delete(messageId); end(value); };
      const aborted = () => settle(reject)(new Error("the broker did not confirm in time"));
      signal.addEventListener("abort", aborted, { once: true });
      this.#awaiting.set(messageId, { resolve: settle(resolve), reject: settle(reject) });
      this.#write({
        cmd: "publish", topic: capability.config.target, qos: 1, retain: false, dup: false, messageId,
        payload: JSON.stringify(capability.confirms ? command : command.input),
        // The broker drops it rather than deliver it late to a resource that was away.
        properties: { contentType: "application/json", payloadFormatIndicator: true, messageExpiryInterval: Math.max(1, Math.ceil(capability.timeoutMs / 1000)) }
      } as Packet);
    });
    if (code === NO_MATCHING_SUBSCRIBERS) throw new NotSent("nothing is listening for this command");
    if (code >= 0x80) throw new NotSent(`the broker refused the command (reason ${code})`, false);
    return null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    clearInterval(this.#tick);
    const socket = this.#socket;
    if (!socket) return;
    this.#write({ cmd: "disconnect", reasonCode: 0 } as Packet);
    this.#ready = false;
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref();
    });
  }
}
