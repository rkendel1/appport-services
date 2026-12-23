/**
 * What a protocol must provide. An adapter moves bytes: it knows topics or paths and nothing of permissions, tenants,
 * schemas or invocation state, which the hub owns for every protocol alike. Adding a protocol is adding one of these.
 */
import type { CompiledCapability, CompiledResource } from "../config.js";
import type { DeviceCommand, DeviceReply } from "../contract.js";

/** The command certainly did not reach the resource. Any other failure of `send` means nobody knows. */
export class NotSent extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) {
    super(message);
    this.name = "NotSent";
    this.retryable = retryable;
  }
}

/** A device that described itself and is not registered. What it says is a claim: nothing acts on it. */
export interface Candidate { readonly source: string; readonly description: Record<string, unknown>; readonly seenAt: string }

export interface Message {
  readonly source: string;
  readonly body: Uint8Array;
  readonly retained?: boolean;
  /** A redelivery, which the hub may have seen. */
  readonly duplicate?: boolean;
  /** Tells the sender it is safe. False when it can no longer be told, so the message will come again. */
  readonly acknowledge?: () => boolean;
}

/** Where an adapter puts what it hears. */
export interface Sink {
  connected(): void;
  disconnected(reason: string): void;
  /** Readings, an event, or a reply, by the registered address it came from. */
  message(message: Message): void;
  /** For protocols where asking is how availability is known. */
  answered(source: string, up: boolean, detail?: string): void;
  candidates(found: readonly Candidate[]): void;
  readonly log: { info(message: string): void; warn(message: string): void };
}

export interface Adapter {
  start(): void;
  /** Resolves with the resource's answer when the protocol carries one back, or null once it is handed over. */
  send(resource: CompiledResource, capability: CompiledCapability, command: DeviceCommand, signal: AbortSignal): Promise<DeviceReply | null>;
  close(): Promise<void>;
}

export const MAX_MESSAGE_BYTES = 256 * 1024;

export function parseJson(body: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { return undefined; }
}
