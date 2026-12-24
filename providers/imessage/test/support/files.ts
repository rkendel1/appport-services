/** An application's files, in memory: each belongs to whoever put it there. The real adapter is tested with AppPort Services. */
import { createHash, randomUUID } from "node:crypto";
import type { ArrivedFile, AttachmentStorage } from "../../src/index.js";

export interface Kept { name: string; contentType?: string | undefined; owner: string; tenant?: string | undefined; bytes: Buffer; metadata?: Readonly<Record<string, string>> }
export class MemoryFiles implements AttachmentStorage {
  readonly kept = new Map<string, Kept>();
  /** Bytes of files that are not complete yet, by the state that `note` was given. */
  readonly begun = new Map<string, { bytes: Buffer; parts: Set<number>; file?: string }>();
  parts = 0;
  readonly part: number;
  onPart: (n: number) => void | Promise<void> = () => undefined;
  constructor(part = 1000) { this.part = part; }

  add(owner: string, name: string, contentType: string | undefined, bytes: Buffer, tenant?: string) {
    const id = randomUUID();
    this.kept.set(id, { name, contentType, owner, tenant, bytes });
    return { type: "blob" as const, id, size: bytes.length, contentType: contentType ?? "application/octet-stream", digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  }
  async read(id: string, as: { tenant?: string; principal?: { id: string } }) {
    const file = this.kept.get(id);
    if (!file || file.owner !== as.principal?.id || file.tenant !== as.tenant) return null;
    // In pieces, as a storage that streams would.
    const content = (async function* () { for (let at = 0; at < file.bytes.length; at += 700) yield file.bytes.subarray(at, at + 700); })();
    return { name: file.name, contentType: file.contentType, size: file.bytes.length, content };
  }
  async write(file: ArrivedFile, as: { tenant?: string }) {
    let state = file.resume;
    if (!state || !this.begun.has(state)) {
      state = `upload-${this.begun.size + 1}`;
      this.begun.set(state, { bytes: Buffer.alloc(file.size), parts: new Set() });
      await file.note(state);
    }
    const upload = this.begun.get(state)!;
    if (upload.file) return { id: upload.file };
    for (let n = 0; n * this.part < file.size; n += 1) {
      if (upload.parts.has(n)) continue;
      await this.onPart(n);
      upload.bytes.set(await file.read(n * this.part, Math.min(this.part, file.size - n * this.part)), n * this.part);
      upload.parts.add(n);
      this.parts += 1;
    }
    upload.file = randomUUID();
    this.kept.set(upload.file, { name: file.name, contentType: file.contentType, owner: file.owner, tenant: as.tenant, bytes: upload.bytes, metadata: file.metadata });
    return { id: upload.file, url: `https://files.example.test/${upload.file}` };
  }
}
