/**
 * What people's own devices have said of a message, person by person. The bridge keeps it; nothing is kept here, nothing
 * is concluded for one person from another, or from silence, and what is not known is called so.
 */
import { AppPortError } from "@appport/protocol";
import { conversationOf, iso, some } from "./contract.js";
import { summaryOf, type Known } from "./conversations.js";

/** `at`: Apple's time of it, if it gave one. `heard`: when it was heard here. `here`: the account said it itself, over AppPort. */
interface Said { readonly at: number | null; readonly heard: number; readonly status?: number | null; readonly here?: boolean }
/** What the bridge knows of a message. `sent` only if it sent it, `sender` only if it is a message, and not something done to one. */
export interface Receipts {
  readonly sent: { readonly to: string[]; readonly group: string | null; readonly name: string | null; readonly direct: boolean; readonly state: "sending" | "unconfirmed" | "accepted" | "rejected"; readonly at?: number; readonly status?: number | null } | null;
  readonly sender: string | null;
  readonly conversation: Known | null;
  readonly by: Readonly<Record<string, { readonly delivered?: Said; readonly read?: Said; readonly failed?: Said }>>;
}

const when = (said: Said | undefined) => (said ? { ...(said.at === null ? {} : { at: iso(said.at) }), observedAt: iso(said.heard) } : {});
/** Those it went to, and then whoever else has answered. The account is neither. */
function people(self: string, { sent, by }: Receipts, answered: (of: string) => unknown): Array<{ participant: string; addressed?: boolean }> {
  const to = sent?.to ?? [];
  const others = Object.keys(by).filter((who) => who !== self && !to.includes(who) && answered(who));
  return [...to, ...others].map((participant) => ({ participant, ...(sent ? { addressed: to.includes(participant) } : {}) }));
}

export function deliveryOf(account: string, self: string, message: string, known: Receipts) {
  const { sent, by } = known;
  if (!sent) throw new AppPortError("imessage.NOT_OWN_MESSAGE", "This message was not sent by the account over AppPort, so nothing says to whom it went");
  const { state, at, status } = sent;
  // A device that has it proves that Apple took it, also where Apple's own answer was lost.
  const source = state === "rejected" || (state === "accepted" && typeof status === "number") ? ("apple" as const) : state === "accepted" ? ("device" as const) : undefined;
  return {
    account, message, conversation: conversationOf(self, sent.to, sent.group, sent.name, sent.direct),
    sending: { status: state, ...(at === undefined ? {} : { at: iso(at) }), ...some("source", source) },
    participants: people(self, known, (who) => by[who]!.delivered ?? by[who]!.failed).map((person) => {
      const { delivered, failed } = by[person.participant] ?? {};
      if (delivered) return { ...person, state: "delivered" as const, ...when(delivered) };
      return failed ? { ...person, state: "failed" as const, ...when(failed), ...some("code", failed.status) } : { ...person, state: "unknown" as const };
    }),
    observedAt: iso(Date.now())
  };
}

export function readingOf(account: string, self: string, message: string, known: Receipts) {
  const { sent, sender, conversation, by } = known;
  const reading = (who: string) => ({ state: by[who]?.read ? ("read" as const) : ("unknown" as const), ...when(by[who]?.read) });
  return {
    account, message,
    ...(sent ? { conversation: conversationOf(self, sent.to, sent.group, sent.name, sent.direct) } : conversation ? { conversation: summaryOf(self, conversation) } : {}),
    participants: people(self, known, (who) => by[who]!.read).map((person) => ({ ...person, ...reading(person.participant) })),
    // Of what the account wrote itself there is nothing for it to have read.
    ...(sender === null || sender === self ? {} : { own: { ...reading(self), ...some("here", by[self]?.read && by[self]!.read!.here === true) } }),
    observedAt: iso(Date.now())
  };
}
