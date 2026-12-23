/**
 * How an operation ends, decided from what is on record and from nothing else. The plant's answer and the device's word
 * move it on; only an observation from after it was sent makes it `verified`.
 */
import { desired, issues, operations, operationSteps } from "./app.js";
import { now, observedOf, verifySeconds, type Observed } from "./_shared.js";

export type Operation = NonNullable<(typeof operations)["$doc"]>;
type Status = Operation["status"];
/** Sent, and not settled for good. `unknown` stays here: a late answer or a later reading can still say. */
export const IN_FLIGHT: readonly Status[] = ["dispatched", "acknowledged", "executed", "unknown"];
const SYSTEM = "facility";
const NEVER_SAID = "It never said it did. It was seen to be so afterwards.";

export const step = async (db: any, operation: string, name: string, by: string, more: { detail?: string; observation?: string } = {}) =>
  db.insert(operationSteps, { operation, n: (await db.find(operationSteps, { operation })).length, step: name, at: now(), by, ...more });

export const same = (a: unknown, b: unknown) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-9 : JSON.stringify(a) === JSON.stringify(b));

export async function openIssue(db: any, issue: { asset?: string; resource?: string; kind: string; summary: string; evidence: string[] }) {
  const open = `${issue.resource ?? issue.asset}:${issue.kind}`;
  const [known] = await db.find(issues, { open });
  if (known) return void (await db.patch(issues, known.id, { evidence: [...new Set([...known.evidence, ...issue.evidence])].slice(-20) }));
  await db.insert(issues, { ...issue, open, openedAt: now(), openedBy: SYSTEM });
}

/** Moves an operation on, unless it has already ended for good. */
export async function advance(db: any, operation: Operation, to: Status, more: Partial<Operation> & { observation?: string; by?: string } = {}): Promise<Operation> {
  const { observation, by = SYSTEM, ...fields } = more;
  if (operation.status === "verified") {
    // Seen before it was heard: the answer is added to the record, and what was seen stands.
    if (to !== "executed" && to !== "unknown" && to !== "failed") return operation;
    const detail = to === "unknown" ? NEVER_SAID : to === "failed" ? fields.detail : undefined;
    await db.patch(operations, operation.id, { detail });
    await step(db, operation.id, to === "executed" ? "executed" : "late answer", by, { ...(fields.detail ? { detail: fields.detail } : {}), ...(observation ? { observation } : {}) });
    return { ...operation, detail } as Operation;
  }
  if (!IN_FLIGHT.includes(operation.status)) return operation;
  // What the device already said it did is not taken back by a slower answer that only says it took it on.
  if (operation.status === "executed" && (to === "acknowledged" || to === "dispatched")) return operation;
  const ended = !["dispatched", "acknowledged", "executed"].includes(to);
  await db.patch(operations, operation.id, { status: to, ...fields, ...(ended ? { endedAt: now() } : {}), ...(to === "executed" ? { verifyBy: later(verifySeconds()) } : {}) });
  if (to !== operation.status) await step(db, operation.id, to, by, { ...(fields.detail ? { detail: fields.detail } : {}), ...(observation ? { observation } : {}) });
  const outcome = ({ verified: "achieved", not_achieved: "missed", failed: "missed", refused: "missed", unknown: "unresolved" } as Partial<Record<Status, "achieved" | "missed" | "unresolved">>)[to];
  if (outcome) for (const d of await db.find(desired, { resource: operation.resource })) if (d.operation === operation.id) await db.patch(desired, d.id, { outcome, judgedAt: now(), ...(observation ? { judgedFrom: observation } : {}) });
  if (to === "not_achieved") await openIssue(db, { asset: operation.asset, resource: operation.resource, kind: `not_achieved:${operation.capability}`, summary: fields.detail ?? "It did not do what it said it did.", evidence: observation ? [observation] : [] });
  return { ...operation, ...fields, status: to } as Operation;
}
export const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

/** The readings of what was asked for, if every one of them is from after it was sent. */
function since(operation: Operation, o: Observed | null) {
  const wanted = Object.entries(operation.expect ?? {});
  if (!o || !wanted.length || !operation.dispatchedAt) return null;
  const read = wanted.map(([name, value]) => ({ name, value, got: o.readings[name] }));
  return read.every(({ got }) => got && got.at >= operation.dispatchedAt! && got.receivedAt >= operation.dispatchedAt!) ? read as Array<{ name: string; value: unknown; got: Observed["readings"][string] }> : null;
}

/** Called when something new is known of a resource: is what was asked for there now? */
export async function verify(db: any, operation: Operation): Promise<Operation> {
  if (!IN_FLIGHT.includes(operation.status)) return operation;
  // Something else was wanted since: what is seen now says nothing about this one.
  const wanted = (await db.find(desired, { resource: operation.resource })).filter((d: any) => d.operation === operation.id);
  if (!wanted.length || wanted.length < Object.keys(operation.expect ?? {}).length) return operation;
  const read = since(operation, await observedOf(db, operation.resource));
  if (!read || !read.every((r) => same(r.value, r.got.value))) return operation;
  const observation = read[0]!.got.observation;
  return advance(db, operation, "verified", { observation, verifiedFrom: observation, detail: operation.status === "unknown" ? NEVER_SAID : undefined });
}

/** Called when its time is up: what can honestly be said of it. */
export async function judge(db: any, operation: Operation): Promise<void> {
  const checked = await verify(db, operation);
  if (checked.status === "verified" || !IN_FLIGHT.includes(checked.status) || checked.endedAt) return;
  const read = since(checked, await observedOf(db, checked.resource));
  const wrong = read?.find((r) => !same(r.value, r.got.value));
  const seen = wrong && `${wrong.name} was to be ${JSON.stringify(wrong.value)} and is ${JSON.stringify(wrong.got.value)}`;
  if (checked.status === "executed" && !checked.expect) return void (await advance(db, checked, "executed", { endedAt: now(), detail: "It says it did it. Nothing it reports would show that." } as Partial<Operation>));
  if (checked.status === "executed" && wrong) return void (await advance(db, checked, "not_achieved", { observation: wrong.got.observation, detail: `It says it did it; ${seen}.` }));
  await advance(db, checked, "unknown", { detail: checked.status === "executed" ? "It says it did it, and nothing was observed since." : `Nothing is known of what it did${seen ? `; ${seen}` : ""}.` });
}
