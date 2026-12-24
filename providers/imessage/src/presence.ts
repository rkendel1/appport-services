/**
 * Who is typing to an account now. In memory, and only while it is so: nothing of it is among the events that wait for
 * the application, nothing is written down, and whoever asks later hears of nothing that has passed.
 *
 * Apple's protocol, as imsg has it, says that someone started and that someone stopped, each once, and gives neither a
 * number to put them in order nor a time after which a start is over. So the time that Apple gives with each decides
 * which is the later one, a start counts for so long and no longer, and all of them end when the connection does.
 */
import { randomUUID } from "node:crypto";
import { AppPortError } from "@appport/protocol";
import { digest, iso, type ImessageEvent, type Message, type PresenceEventType } from "./contract.js";

/** How long someone counts as typing after they were said to start. imsg names no such time: this is a choice, and the operator's. */
export const TYPING_SECONDS = 60;
/** Events kept for those who wait for them, who are there. */
const KEPT = 200;

export interface Typed { readonly id: string; readonly conversation: Message["conversation"]; readonly participant: string; readonly typing: boolean; /** Apple's time of it, in ms, if it gave one. */ readonly at: number | null }
interface Typist { readonly id: string; readonly conversation: Message["conversation"]; readonly participant: string; readonly since: number; until: number; timer: NodeJS.Timeout }

export class Presence {
  readonly #typing = new Map<string, Typist>();
  /** The last thing heard of each, by Apple's time, so that nothing counts that comes late or, after an interruption, again. */
  readonly #last = new Map<string, { readonly id: string; readonly at: number }>();
  readonly #epoch = randomUUID().slice(0, 8);
  readonly #waiting = new Set<() => void>();
  #events: Array<{ readonly position: number; readonly event: ImessageEvent }> = [];
  #position = 0;

  constructor(private readonly account: { readonly name: string; readonly tenant: string | undefined }, private readonly forMs: number) {}

  heard({ id, conversation, participant, typing, at: said }: Typed): void {
    const now = Date.now();
    const at = Math.min(said ?? now, now);
    const key = `${conversation.id}\0${participant}`;
    for (const [other, last] of this.#last) if (last.at + this.forMs < now) this.#last.delete(other);
    // Older than what is known, or over already: it was on its way while the account was not connected.
    const last = this.#last.get(key);
    if (id === last?.id || at < (last?.at ?? 0) || at + this.forMs <= now) return;
    this.#last.set(key, { id, at });
    const known = this.#typing.get(key);
    if (!typing) return this.#stop(key, "stopped", at);
    const until = at + this.forMs;
    if (known) clearTimeout(known.timer);
    const typist: Typist = { ...(known ?? { id, conversation, participant, since: at }), until, timer: setTimeout(() => this.#stop(key, "expired"), until - now) };
    typist.timer.unref();
    this.#typing.set(key, typist);
    if (!known) this.#tell("presence.typing.started", id, at, { conversation, participant, expiresAt: iso(until) });
  }

  /** The connection is gone, and with it whatever would say that someone stops. */
  clear(): void { for (const key of [...this.#typing.keys()]) this.#stop(key, "disconnected"); }

  #stop(key: string, reason: "stopped" | "expired" | "disconnected", at = Date.now()): void {
    const typist = this.#typing.get(key);
    if (!typist) return;
    clearTimeout(typist.timer);
    this.#typing.delete(key);
    this.#tell("presence.typing.stopped", `${typist.id}:stopped`, at, { conversation: typist.conversation, participant: typist.participant, reason });
  }

  #tell(type: PresenceEventType, of: string, at: number, data: Record<string, unknown>): void {
    const { name, tenant } = this.account;
    const event = { id: digest(`${name}\0typing\0${of}`), type, provider: "imessage" as const, account: name, ...(tenant !== undefined ? { tenant } : {}), at: iso(at), data };
    this.#events = [...this.#events, { position: (this.#position += 1), event }].slice(-KEPT);
    for (const wake of [...this.#waiting]) wake();
  }

  /** Who types now, and what has changed since `cursor`: at once if something has, or if there is no cursor yet, or else when something does. */
  async read({ cursor, waitMs = 0 }: { cursor?: string | undefined; waitMs?: number | undefined }, signal: AbortSignal) {
    const [epoch, seen] = (cursor ?? "").split(".");
    const known = epoch === this.#epoch && /^\d+$/.test(seen ?? "");
    const from = known ? Number(seen) : this.#position;
    if (known && this.#position <= from && waitMs > 0 && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); this.#waiting.delete(done); resolve(); };
        const timer = setTimeout(done, waitMs);
        signal.addEventListener("abort", done, { once: true });
        this.#waiting.add(done);
      });
    }
    if (signal.aborted) throw new AppPortError("CANCELLED", "The read was cancelled");
    return {
      typing: [...this.#typing.values()].map(({ conversation, participant, since, until }) => ({ conversation, participant, since: iso(since), expiresAt: iso(until) })),
      // What is long over is told to nobody, also not to someone who was away.
      events: this.#events.filter((e) => e.position > from && Date.parse(e.event.at) + this.forMs > Date.now()).map((e) => e.event),
      cursor: `${this.#epoch}.${this.#position}`
    };
  }

  close(): void {
    for (const { timer } of this.#typing.values()) clearTimeout(timer);
    this.#typing.clear();
    for (const wake of [...this.#waiting]) wake();
  }
}
