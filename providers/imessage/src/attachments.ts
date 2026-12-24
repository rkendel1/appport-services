/**
 * Attachments of one account: what arrives goes into the application's own storage, and what is sent comes from there.
 * Files change hands with the bridge in a directory beside its socket; only their names are in the protocol.
 */
import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppPortError, type BlobRef, type Principal } from "@appport/protocol";
import type { Bridge, BridgeResult } from "./bridge.js";
import { conversationOf, iso, some, type Attachment } from "./contract.js";

/** Where the application keeps its files. AppPort Services' is `providerFiles`; an application may bring another. */
export interface AttachmentStorage {
  /** A file, read with the rights of the person or agent who is sending it. Null when they have no such file. */
  read(file: string, as: { readonly tenant?: string | undefined; readonly principal?: Principal | undefined; readonly signal: AbortSignal }): Promise<StoredFile | null>;
  /** Keeps a file that arrived, as the application, and answers when it is kept for good. */
  write(file: ArrivedFile, as: { readonly tenant?: string | undefined; readonly signal: AbortSignal }): Promise<{ readonly id: string; readonly url?: string | undefined }>;
}
export interface StoredFile { readonly name: string; readonly contentType?: string | undefined; readonly size: number; readonly content: Uint8Array | AsyncIterable<Uint8Array> }
export interface ArrivedFile {
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly sha256: string;
  /** `imessage:<account>`, for a policy to say who may read it. */
  readonly owner: string;
  readonly metadata: Readonly<Record<string, string>>;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** What an earlier `write` of this file said to `note` before it was interrupted. */
  readonly resume?: string | undefined;
  /** Remembers how to go on with it. */
  note(state: string): Promise<void>;
}

export interface AttachmentLimits { readonly maxBytes?: number | undefined; readonly types?: readonly string[] | undefined }
export interface AttachmentInput { readonly file: BlobRef; readonly name?: string | undefined }
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
/** Per account, so that one does not keep another waiting. */
const AT_ONCE = 2;
/** Longer than the bridge itself tries, so that its answer comes first. */
export const TRANSFER_WAIT_MS = 35 * 60_000;
const ASK_WAIT_MS = 10_000;
const RECONNECT_MS = 1_000;
const RETRY_MS = [5_000, 30_000, 120_000, 600_000];
/** The bridge or Apple is away: not a failure of the attachment. */
const AWAY = new Set(["not_connected", "no_bridge", "gone", "stopping"]);
/** Would end the same way again. */
const FINAL = new Set(["too_large", "type_not_allowed", "unsupported"]);

interface Note { readonly upload?: string; readonly file?: BlobRef; readonly failed?: { readonly reason: string; readonly retryable: boolean } }
class Trouble extends Error { constructor(readonly reason: string) { super(reason); } }

/** Lets so many in at once. */
class Turns {
  #waiting: Array<() => void> = [];
  constructor(private free: number) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try { return await work(); } finally {
      const next = this.#waiting.shift();
      if (next) next(); else this.free += 1;
    }
  }
}

// ── What a file is ────────────────────────────────────────────────────────────────────────────────────────────────

const starts = (...hex: string[]) => (head: Buffer) => hex.some((h) => head.subarray(0, h.length / 2).equals(Buffer.from(h, "hex")));
const brand = (names: RegExp) => (head: Buffer) => head.subarray(4, 8).toString("latin1") === "ftyp" && names.test(head.subarray(8, 12).toString("latin1"));
/** How the formats begin that iMessage carries most. What is not here is taken as it is declared. */
const BEGINNINGS: ReadonlyArray<readonly [type: string, begins: (head: Buffer) => boolean]> = [
  ["image/png", starts("89504e470d0a1a0a")], ["image/jpeg", starts("ffd8ff")], ["image/gif", starts("47494638")],
  ["image/webp", (head) => head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP"],
  ["image/heic", brand(/^(hei|hev|mif1|msf1)/)], ["image/heif", brand(/^(hei|hev|mif1|msf1)/)],
  ["video/quicktime", (head) => brand(/^qt/)(head) || /^(moov|mdat|wide|free|skip)$/.test(head.subarray(4, 8).toString("latin1"))],
  ["audio/mp4", brand(/^(M4A|M4B|mp4|iso|dash)/)], ["audio/x-m4a", brand(/^(M4A|M4B|mp4|iso|dash)/)],
  ["video/mp4", brand(/^(?!qt|hei|hev|mif1|msf1|M4A|M4B)/)], ["application/pdf", starts("255044462d")], ["audio/x-caf", starts("63616666")]
];
const plainType = (type: string | null | undefined) => type?.split(";")[0]!.trim().toLowerCase() || undefined;

/** Whether the content begins as its type does, and what it is if that can be told. */
export function recognise(declared: string | null | undefined, head: Buffer): { type: string; contradicts: boolean } {
  const type = plainType(declared);
  const known = BEGINNINGS.find(([t]) => t === type);
  if (type && (!known || known[1](head))) return { type, contradicts: false };
  return { type: BEGINNINGS.find(([, begins]) => begins(head))?.[0] ?? "application/octet-stream", contradicts: type !== undefined };
}

/** A name comes from whoever sent the file. It stays a name: no directory, nothing invisible. */
export function safeName(name: string): string {
  const last = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").split(/[/\\]/).at(-1)!.trim();
  return /^\.*$/.test(last) ? "attachment" : [...last].slice(-200).join("");
}

export class Attachments {
  readonly #jobs = new Map<string, Promise<Attachment | undefined>>();
  readonly #moving = new Set<string>();
  readonly #offers = new Map<string, Promise<unknown>>();
  readonly #arriving = new Turns(AT_ONCE);
  readonly #leaving = new Turns(AT_ONCE);
  readonly #closed = new AbortController();
  readonly #maxBytes: number;

  constructor(
    private readonly account: { readonly name: string; readonly tenant: string | undefined; readonly bridge: Bridge },
    private readonly socket: string,
    private readonly storage: AttachmentStorage,
    private readonly limits: AttachmentLimits,
    private readonly log: (level: "info" | "warn", message: string) => void,
    private readonly retryMs: readonly number[] = RETRY_MS
  ) { this.#maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES; }

  close(): void { this.#closed.abort(); }

  #directory(): string {
    const name = this.account.bridge.status?.files;
    if (!name || !/^[\w-][\w.-]*$/.test(name)) throw new Trouble("no_bridge");
    return join(dirname(this.socket), name);
  }
  #allowed(type: string | undefined): boolean {
    const { types } = this.limits;
    return !types || (type !== undefined && types.some((t) => (t.endsWith("/*") ? type.startsWith(t.slice(0, -1)) : t === type)));
  }

  // ── Arriving ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** One is to be fetched. Resolves with how that ended; with nothing if there is no longer such an attachment, or no longer anyone to ask. */
  arrive(id: string): Promise<Attachment | undefined> {
    const running = this.#jobs.get(id);
    if (running) return running;
    const job = this.#bring(id).catch(() => undefined).finally(() => this.#jobs.delete(id));
    this.#jobs.set(id, job);
    return job;
  }

  async #bring(id: string): Promise<Attachment | undefined> {
    const pause = (ms: number) => delay(ms, undefined, { signal: this.#closed.signal, ref: false });
    for (let attempt = 0; ; ) {
      this.#closed.signal.throwIfAborted();
      const found = await this.account.bridge.call({ type: "attachment", id });
      if (!found.ok && !AWAY.has(found.error.code)) return undefined;
      if (!found.ok) { await pause(RECONNECT_MS); continue; }
      const note = noteOf(found.value);
      if (note.file || note.failed) return this.#view(found.value);
      try {
        await this.#arriving.run(async () => {
          this.#moving.add(id);
          try { await this.#store(id, found.value, note); } finally { this.#moving.delete(id); }
        });
      } catch (error) {
        this.#closed.signal.throwIfAborted();
        const reason = error instanceof Trouble ? error.reason : "storage_failed";
        if (AWAY.has(reason)) { await pause(RECONNECT_MS); continue; }
        // What a storage says may name a file, and a file's name is its sender's business.
        this.log("warn", `attachment=${id} ${reason}${error instanceof Trouble ? "" : ` (${(error as Error)?.name})`}`);
        const wait = FINAL.has(reason) ? undefined : this.retryMs[attempt++];
        if (wait === undefined) await this.#note(id, { failed: { reason, retryable: !FINAL.has(reason) } }, true).catch(() => pause(RECONNECT_MS));
        else await pause(wait);
      }
    }
  }

  async #store(id: string, record: any, note: Note): Promise<void> {
    if (record.size > this.#maxBytes) throw new Trouble("too_large");
    if (record.mimeType && !this.#allowed(plainType(record.mimeType))) throw new Trouble("type_not_allowed");
    const fetched = await this.account.bridge.call({ type: "fetch", id, max: this.#maxBytes }, TRANSFER_WAIT_MS);
    if (!fetched.ok) throw new Trouble(fetched.error.code);
    const { file: name, size, sha256 } = fetched.value as { file: string; size: number; sha256: string };
    const file = await open(join(this.#directory(), name), "r");
    try {
      const hash = createHash("sha256");
      const head = Buffer.alloc(16);
      await file.read(head, 0, 16, 0);
      for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== sha256) {
        await this.#note(id, note, true);
        throw new Trouble("corrupt");
      }
      const { type: contentType } = recognise(record.mimeType, head);
      if (!this.#allowed(contentType)) throw new Trouble("type_not_allowed");
      const stored = await this.storage.write({
        name: safeName(record.name), contentType, size, sha256, owner: `imessage:${this.account.name}`,
        metadata: { provider: "imessage", account: this.account.name, message: record.guid, attachment: id, sha256, ...some("declaredType", record.mimeType as string | null) },
        read: async (offset, length) => {
          const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, offset);
          return buffer.subarray(0, bytesRead);
        },
        resume: note.upload,
        note: (upload) => this.#note(id, { upload })
      }, { tenant: this.account.tenant, signal: this.#closed.signal });
      await this.#note(id, { file: { type: "blob", id: stored.id, size, contentType, digest: `sha256:${sha256}`, ...some("url", stored.url) } }, true);
      this.log("info", `attachment=${id} stored bytes=${size}`);
    } finally { await file.close(); }
  }

  /** Kept by the bridge with the attachment, so that whoever goes on after a restart knows. With `release` the bridge deletes its copy. */
  async #note(id: string, note: Note, release = false): Promise<void> {
    const noted = await this.account.bridge.call({ type: "note", id, note: JSON.stringify(note), release });
    if (!noted.ok) throw new Trouble(noted.error.code);
  }

  #view(a: any): Attachment {
    const { file, failed } = noteOf(a);
    return {
      id: a.id, message: a.guid, conversation: conversationOf(this.account.bridge.status?.account ?? "", [...a.participants, a.sender], a.group, a.groupName, a.direct), sender: a.sender, at: iso(a.at),
      name: safeName(a.name), ...some("mimeType", a.mimeType as string | null), ...some("size", file?.size ?? (a.size as number | null)), ...some("sha256", a.sha256 as string | null),
      status: file ? "stored" : failed ? "failed" : this.#moving.has(a.id) ? "transferring" : "waiting", ...some("file", file), ...some("failure", failed),
      details: { ...some("uti", a.uti as string | null), ...some("width", a.width as number | null), ...some("height", a.height as number | null), voice: a.voice === true, sticker: a.sticker === true }
    };
  }

  async get(id: string): Promise<Attachment> {
    const found = await this.account.bridge.call({ type: "attachment", id }, ASK_WAIT_MS);
    if (found.ok) return this.#view(found.value);
    if (AWAY.has(found.error.code)) throw new AppPortError("imessage.UNAVAILABLE", `${this.account.name} cannot be used now: ${found.error.message}`, { retryable: true });
    throw new AppPortError("NOT_FOUND", "There is no such attachment, or no longer");
  }

  /** Fetches it if it is not here yet: also one that was given up. */
  async download(id: string, waitMs: number, signal: AbortSignal): Promise<Attachment> {
    const now = await this.get(id);
    if (now.status === "stored") return now;
    if (!this.#jobs.has(id)) {
      // Under a new event, because the one before said that it failed.
      const offer = this.#offers.get(id) ?? this.account.bridge.call({ type: "offer", id }).finally(() => this.#offers.delete(id));
      this.#offers.set(id, offer);
      await offer;
    }
    const enough = new AbortController();
    await Promise.race([this.#jobs.get(id), delay(waitMs, undefined, { signal: AbortSignal.any([enough.signal, signal]) }).catch(() => undefined)]);
    enough.abort();
    return this.get(id);
  }

  // ── Leaving ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Reads the files as whoever sends them, checks them, and has them ready for the bridge until it has answered `send`. */
  sending(inputs: readonly AttachmentInput[], as: { principal?: Principal | undefined; signal: AbortSignal }, send: (files: unknown[]) => Promise<BridgeResult>): Promise<BridgeResult> {
    return this.#leaving.run(async () => {
      const paths: string[] = [];
      try {
        const files = [];
        for (const [i, input] of inputs.entries()) {
          if (as.signal.aborted) throw new AppPortError("CANCELLED", "The call was cancelled; nothing was sent");
          const path = join(this.#directory(), randomUUID());
          paths.push(path);
          files.push({ file: path.slice(path.lastIndexOf("/") + 1), ...(await this.#put(i + 1, input, path, as)) });
        }
        return await send(files);
      } finally { await Promise.all(paths.map((path) => rm(path, { force: true }))); }
    });
  }

  async #put(n: number, input: AttachmentInput, path: string, as: { principal?: Principal | undefined; signal: AbortSignal }) {
    // By number: the text of an error is kept in the host's record of the call.
    const refuse = (why: string, reason: string) => new AppPortError("INVALID_INPUT", `Attachment ${n} ${why}. Nothing was sent`, { details: { attachment: n, reason } });
    const stored = await this.storage.read(input.file.id, { tenant: this.account.tenant, ...as });
    if (!stored) throw new AppPortError("NOT_FOUND", `Attachment ${n} is no file that the caller may read. Nothing was sent`, { details: { attachment: n } });
    if (stored.size === 0) throw refuse("is empty", "empty");
    if (stored.size > this.#maxBytes) throw refuse(`is larger than ${this.#maxBytes} bytes`, "too_large");
    const hash = createHash("sha256");
    let [size, head] = [0, Buffer.alloc(0)];
    const file = await open(path, "wx", 0o600);
    try {
      for await (const chunk of stored.content instanceof Uint8Array ? [stored.content] : stored.content) {
        size += chunk.byteLength;
        if (size > stored.size) break;
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16)]);
        hash.update(chunk);
        await file.writeFile(chunk);
      }
    } finally { await file.close(); }
    const sha256 = hash.digest("hex");
    if (size !== stored.size || size !== input.file.size || (input.file.digest?.startsWith("sha256:") && input.file.digest !== `sha256:${sha256}`)) throw refuse("is not the file that its reference describes", "changed");
    const { type, contradicts } = recognise(stored.contentType ?? input.file.contentType, head);
    if (contradicts) throw refuse("does not begin as a file of its content type does", "type_mismatch");
    if (!this.#allowed(type)) throw refuse("has a content type that this host does not allow", "type_not_allowed");
    return { name: safeName(input.name ?? stored.name), mimeType: type, size, sha256 };
  }
}

function noteOf(record: { note?: unknown }): Note {
  try { return (typeof record.note === "string" && JSON.parse(record.note)) || {}; } catch { return {}; }
}
