/** An `EventLog` in one append-only file, so a consumer's cursor is still good after the host restarts. */
import { randomBytes } from "node:crypto";
import { existsSync, openSync, readFileSync, renameSync, writeFileSync, writeSync, fsyncSync } from "node:fs";

export class FileEventLog {
  #file; #max; #epoch; #entries; #seq;

  constructor(file, { maxEvents = 5000 } = {}) {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
    // The last line is empty, or was cut off by a crash before its event was acknowledged to anyone.
    lines.pop();
    const [head, ...kept] = lines.map((line) => JSON.parse(line));
    this.#max = maxEvents;
    this.#epoch = head?.epoch ?? randomBytes(6).toString("hex");
    this.#entries = kept.slice(-maxEvents);
    this.#seq = this.#entries.at(-1)?.seq ?? head?.seq ?? 0;
    writeFileSync(`${file}.new`, [{ epoch: this.#epoch, seq: this.#seq }, ...this.#entries].map((entry) => `${JSON.stringify(entry)}\n`).join(""), { mode: 0o600 });
    renameSync(`${file}.new`, file);
    this.#file = openSync(file, "a");
  }

  append(event) {
    const entry = { seq: this.#seq + 1, event };
    writeSync(this.#file, `${JSON.stringify(entry)}\n`);
    fsyncSync(this.#file);
    this.#seq = entry.seq;
    this.#entries.push(entry);
    if (this.#entries.length > this.#max) this.#entries.shift();
  }

  read(cursor, limit) {
    const oldest = this.#seq - this.#entries.length;
    const [epoch, seq] = (cursor ?? `${this.#epoch}.${oldest}`).split(".");
    const known = epoch === this.#epoch && Number(seq) >= oldest && Number(seq) <= this.#seq;
    const from = known ? Number(seq) - oldest : 0;
    return { gap: !known, entries: this.#entries.slice(from, from + limit).map((entry) => ({ cursor: `${this.#epoch}.${entry.seq}`, event: entry.event })) };
  }

  latest() { return `${this.#epoch}.${this.#seq}`; }
}
