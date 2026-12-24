/**
 * The account's conversations, as far as its own device has seen them. Apple has no directory to ask: one is known from
 * the first message or change that names it. The bridge keeps what Apple's protocol needs to write to a group, and this
 * asks it; nothing is kept here.
 */
import { AppPortError } from "@appport/protocol";
import type { Bridge, BridgeResult } from "./bridge.js";
import { conversationOf, digits, iso, MAX_PEOPLE, some, toHandle, type Conversation, type Participant } from "./contract.js";

/** A conversation as the bridge keeps it. `participants` are everyone but the account. */
export interface Known {
  readonly id: string; readonly direct: boolean; readonly group: string | null; readonly participants: string[]; readonly member: boolean;
  readonly name: string | null; readonly photo: boolean; readonly version: number; readonly first: number; readonly last: number | null; readonly changed: number;
}

const unavailable = (account: string, why: string) => new AppPortError("imessage.UNAVAILABLE", `${account} cannot be used now: ${why}`, { retryable: true });
const unknown = (what: string) => new AppPortError("imessage.UNKNOWN_CONVERSATION", `Nothing has been seen of ${what} here`);
const refuse = (code: string, message: string, participants?: readonly string[]) => new AppPortError(`imessage.${code}`, `${message}. Nothing was sent`, participants ? { details: { participants: [...participants] } } : {});

/** One participant is one address. Apple does not say which addresses are the same person's. */
export function participantOf(handle: string): Participant {
  const address = handle.replace(/^(tel|mailto):/, "");
  return { handle, address, kind: address.includes("@") ? "email" : digits.test(address) ? "phone" : "other" };
}

export const detailsOf = (c: Known) => ({ ...some("groupId", c.group), ...(c.direct ? {} : { version: c.version }) });

const view = (c: Known): Conversation => ({
  id: c.id, kind: c.direct ? "direct" : "group", ...some("name", c.name), participantCount: c.participants.length, member: c.member, photo: c.photo,
  firstSeenAt: iso(c.first), ...(c.last === null ? {} : { lastMessageAt: iso(c.last) }), details: detailsOf(c)
});

export class Conversations {
  constructor(private readonly account: { readonly name: string; readonly bridge: Bridge }) {}

  async #ask(request: { type: string; [field: string]: unknown }, what: string): Promise<any> {
    const found: BridgeResult = await this.account.bridge.call(request, 10_000);
    if (found.ok) return found.value;
    throw found.error.code === "unknown_conversation" ? unknown(what) : unavailable(this.account.name, found.error.message);
  }

  async list(input: { kind?: "direct" | "group" | undefined; cursor?: string | undefined; limit?: number | undefined }, participant?: string) {
    const { items, next, since } = await this.#ask({ type: "list", kind: input.kind, participant, after: input.cursor, limit: input.limit ?? 50 }, "any");
    return { items: (items as Known[]).map(view), ...some("cursor", next as string | null), coverage: "observed" as const, since: iso(since) };
  }

  known(id: string): Promise<Known> { return this.#ask({ type: "conversation", id }, "this conversation"); }
  async get(id: string) { return view(await this.known(id)); }

  async participants(id: string) {
    const { participants, member } = await this.known(id);
    return { conversation: id, items: participants.map(participantOf), member };
  }

  async participant(input: { participant: string; cursor?: string | undefined; limit?: number | undefined }) {
    const handle = /^(tel|mailto):|^[^:]*$/i.test(input.participant) ? toHandle(input.participant) : input.participant;
    const { items, ...page } = await this.list(input, handle);
    if (!items.length && !input.cursor) throw unknown("this participant");
    return { participant: participantOf(handle), conversations: items, ...page };
  }

  /** Who is in the group now and who will be. Apple's own rules, so that nobody is asked to do what no iPhone would. */
  async change(id: string, how: "add" | "remove", people: readonly string[]): Promise<{ from: string[]; to: string[] }> {
    const { direct, member, participants: from } = await this.known(id);
    if (direct) throw refuse("NOT_A_GROUP", "This is a conversation with one person. imessage.groups.create makes a group");
    if (!member) throw refuse("NOT_A_MEMBER", "The account is no longer in this group");
    const already = people.filter((p) => from.includes(p) === (how === "add"));
    if (already.length) throw refuse(how === "add" ? "ALREADY_IN_GROUP" : "NOT_IN_GROUP", `${already.length} of them ${already.length === 1 ? "is" : "are"} ${how === "add" ? "already" : "not"} in the group`, already);
    const to = how === "add" ? [...from, ...people].sort() : from.filter((p) => !people.includes(p));
    // Of three or more, the account among them, before and after.
    if (Math.min(from.length, to.length) < 2) throw refuse("GROUP_TOO_SMALL", how === "add" ? "Apple adds people only to a group of three or more" : "Apple removes people only from a group of four or more");
    if (to.length >= MAX_PEOPLE) throw refuse("GROUP_TOO_LARGE", `A group has at most ${MAX_PEOPLE} people`);
    return { from, to };
  }
}

/** The id of a conversation as someone gives it: two people's is called what the other one is. */
export const idOf = (conversation: string) => (conversation.startsWith("group:") ? conversation : toHandle(conversation));

/** The people of a group to be made, or to be added or removed: the account itself is none of them. */
export function othersOf(self: string, people: readonly string[]): string[] {
  const handles = [...new Set(people.map(toHandle))];
  if (handles.includes(self)) throw new AppPortError("INVALID_INPUT", "The account itself is not one of the participants to name. It cannot leave a group here");
  return handles;
}

export const summaryOf = (self: string, c: Known) => conversationOf(self, c.participants, c.group, c.name, c.direct);
