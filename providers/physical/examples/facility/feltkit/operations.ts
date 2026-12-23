/**
 * Having equipment do something. Asking, agreeing and doing are separate, and who may do each is separate.
 *
 *   request ──► validated ──► pending_approval ──► authorized ──► dispatched ──► acknowledged ──► executed ──► verified
 *                                  (a person who holds operations.perform)            (_outcomes.ts, observe.ts)
 *
 * An agreement here is this application's own. The plant decides again, for this application and this device, at the
 * moment of sending, so what was taken back while a request waited is refused then.
 */
import type { Resource } from "@appport/physical";
import { invocationId } from "@appport/physical/invocation";
import { fromJSONSchema } from "@appport/schema";
import { fail, s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app, desired, observations, operations, operationSteps } from "./app.js";
import { advance, later, step, verify, type Operation } from "./_outcomes.js";
import { aboutOf, APPROVAL_MINUTES, feedOf, mustAsset, now, resourceOf, verifySeconds } from "./_shared.js";
import { plant, written } from "./plant.js";

const asked = {
  key: s.string({ minLength: 8, maxLength: 200 }), asset: s.string(), capability: s.string(), input: s.record(s.unknown()),
  reason: s.string({ minLength: 3, maxLength: 1000 }), evidence: s.optional(s.array(s.string())),
  /** For whom EVE asks, and its invocation there: what the connector was told by Org EVE, not by the model. */
  onBehalfOf: s.optional(s.string()), via: s.optional(s.string()),
};

/** Checks a request and leaves it waiting for someone who may agree to it. Nothing is sent. */
export const request = app.mutation({
  access: "operations.request",
  capability: { name: "operations.request", description: "Ask for connected equipment to do something. It is done only once a person who may operate it agrees." },
  args: asked, returns: s.object({ operation: s.string(), status: s.string() }),
  handler: async (ctx, { evidence = [], ...a }) => {
    const { db } = ctx;
    const by = ctx.auth.requirePrincipal().id;
    const [known] = await db.find(operations, { key: a.key });
    if (known) return known.requestedBy === by ? { operation: known.id, status: known.status } : fail("CONFLICT", "That key was used by someone else.");
    const asset = await mustAsset(db, a.asset);
    if (asset.lifecycle !== "in_service") fail("FAILED_PRECONDITION", `${asset.name} is ${asset.lifecycle.replaceAll("_", " ")}.`);
    const resource = (await resourceOf(db, asset.id)) ?? fail("FAILED_PRECONDITION", `${asset.name} is not connected.`);
    const about = (await aboutOf(db, resource))?.about as Resource | undefined;
    const offered = about?.capabilities.find((c) => c.name === a.capability && c.effect === "actuation") ?? fail("NOT_FOUND", `${asset.name} offers no operation ${a.capability}.`);
    const checked = fromJSONSchema(offered.input as never).validate(a.input);
    if (!checked.ok) fail("INVALID_ARGUMENT", `That is not what ${a.capability} takes: ${checked.issues.map((i) => i.message).join("; ")}`);
    for (const id of evidence) if ((await db.get(observations, id))?.asset !== asset.id) fail("INVALID_ARGUMENT", `${id} is not an observation of this asset.`);
    // What was asked for that it also reports: seeing that is how anyone will know.
    const expect = Object.fromEntries(Object.entries(a.input).filter(([name]) => name in about!.properties));
    const id = await db.insert(operations, { ...a, evidence, resource, requestedBy: by, requestedAt: now(), status: "pending_approval", expiresAt: later(APPROVAL_MINUTES * 60), expect: Object.keys(expect).length ? expect : null });
    await step(db, id, "requested", by, { detail: a.reason });
    await step(db, id, "validated", "facility");
    return { operation: id, status: "pending_approval" };
  },
});

export const reject = app.mutation({
  access: "operations.perform",
  args: { operation: s.string(), why: s.string({ minLength: 3 }) }, returns: s.null(),
  handler: async (ctx, { operation, why }) => {
    const by = ctx.auth.requirePrincipal().id;
    const o = (await ctx.db.get(operations, operation)) ?? fail("NOT_FOUND", "No such request.");
    if (o.status !== "pending_approval") fail("FAILED_PRECONDITION", `It is ${o.status} already.`);
    await ctx.db.patch(operations, operation, { status: "rejected", comment: why, endedAt: now() });
    await step(ctx.db, operation, "rejected", by, { detail: why });
    return null;
  },
});

/**
 * A person agrees, and it is on record as sent before anything is: a crash from here on leaves it `dispatched`, which ends
 * as `unknown`, and is not sent again. `despite` names an earlier operation nobody knows the outcome of.
 */
export const authorize = app.mutation({
  access: "operations.perform", visibility: "internal",
  args: { operation: s.string(), comment: s.optional(s.string()), despite: s.optional(s.string()) }, returns: s.doc(operations),
  handler: async (ctx, { operation, comment, despite }): Promise<Operation> => {
    const { db } = ctx;
    const who = ctx.auth.requirePrincipal();
    if (who.type !== "user") fail("FORBIDDEN", "A person agrees to this; an agent or a service does not.");
    const o = (await db.get(operations, operation)) ?? fail("NOT_FOUND", "No such request.");
    if (o.status !== "pending_approval") fail("FAILED_PRECONDITION", `It is ${o.status} already.`);
    if (o.expiresAt! < now()) fail("FAILED_PRECONDITION", "It waited too long to be agreed to. Ask again.");
    if ((await mustAsset(db, o.asset)).lifecycle !== "in_service" || (await resourceOf(db, o.asset)) !== o.resource) fail("FAILED_PRECONDITION", "The asset has changed since this was asked. Ask again.");
    for (const other of (await db.find(operations, { resource: o.resource })).filter((x) => x.capability === o.capability && x.id !== o.id)) {
      if (["dispatched", "acknowledged"].includes(other.status)) fail("CONFLICT", "It is still doing the last thing it was asked.");
      const [wanted] = await db.find(desired, { resource: o.resource });
      if (other.status !== "unknown" || wanted?.operation !== other.id) continue;
      if (despite !== other.id) fail("CONFLICT", "Nobody knows whether it did the last thing it was asked. Look at it, then ask for this knowing that.", { unknown: other.id });
      await step(db, other.id, "superseded", who.id, { detail: `${who.id} asked for something else, knowing this one's outcome is unknown.` });
    }
    const at = now(), feed = await feedOf(db);
    const sent = {
      status: "dispatched" as const, authorizedBy: who.id, authorizedAt: at, dispatchedAt: at, verifyBy: later(verifySeconds()), ...(comment ? { comment } : {}),
      ...(feed?.principal ? { invocation: invocationId({ principalId: feed.principal, idempotencyKey: `operation:${o.id}`, resource: o.resource, capability: o.capability }) } : {}),
    };
    await db.patch(operations, o.id, sent);
    await step(db, o.id, "authorized", who.id, comment ? { detail: comment } : {});
    await step(db, o.id, "dispatched", "facility");
    for (const [property, value] of Object.entries(o.expect ?? {})) {
      const key = `${o.resource}/${property}`;
      const [known] = await db.find(desired, { key });
      const want = { value, operation: o.id, setBy: who.id, setAt: at, outcome: "waiting" as const };
      if (known) await db.patch(desired, known.id, want);
      else await db.insert(desired, { key, resource: o.resource, property, ...want });
    }
    return { ...o, ...sent };
  },
});

type Ending = { operation: string; status: string; detail?: string };
const ending = s.object({ operation: s.string(), status: s.string(), detail: s.optional(s.string()) });
async function carryOut(ctx: { runMutation: (fn: any, args: any) => Promise<any> }, agreed: { operation: string; comment?: string; despite?: string }): Promise<Ending> {
  const o = await written<Operation>(ctx, api.operations.authorize, agreed);
  const answer = await plant(ctx)("physical.actuate", { resource: o.resource, capability: o.capability, input: o.input }, { idempotencyKey: `operation:${o.id}` });
  return written(ctx, api.operations.answered, { operation: o.id, answer });
}

/** Agrees to what was asked and has it done. It answers when the plant does; whether it came about is found out later. */
export const approve = app.action({
  access: "operations.perform",
  args: { operation: s.string(), comment: s.optional(s.string()), despite: s.optional(s.string()) }, returns: ending,
  handler: (ctx, agreed): Promise<Ending> => carryOut(ctx, agreed),
});

/** For a person who may do it themselves: asks and agrees in one. */
export const perform = app.action({
  access: "operations.perform",
  args: { key: asked.key, asset: asked.asset, capability: asked.capability, input: asked.input, reason: asked.reason, evidence: asked.evidence, despite: s.optional(s.string()) },
  returns: ending,
  handler: async (ctx, { despite, ...request }): Promise<Ending> => {
    const made = await ctx.runMutation(api.operations.request, request);
    // Pressed twice, or sent again by a browser: it is what it is, and nothing is sent.
    if (made.status !== "pending_approval") return made;
    return carryOut(ctx, { operation: made.operation, ...(despite ? { despite } : {}) });
  },
});

/** Writes down what the plant answered. What it did not say, is not known; it is never read as a failure. */
export const answered = app.mutation({
  access: "operations.perform", visibility: "internal",
  args: { operation: s.string(), answer: s.record(s.unknown()) }, returns: ending,
  handler: async (ctx, { operation, answer: raw }) => {
    const { db } = ctx;
    const answer = raw as { outcome: string; value?: { status: string; invocationId: string; error?: { message: string } }; error?: { code: string; message: string; details?: { reason?: string; invocationId?: string } }; provider?: Record<string, unknown>; receipt?: Record<string, unknown> };
    let o = (await db.get(operations, operation)) ?? fail("NOT_FOUND", "No such request.");
    const invocation = answer.value?.invocationId ?? answer.error?.details?.invocationId;
    const kept = { ...(invocation ? { invocation } : {}), ...(answer.provider ? { provider: answer.provider } : {}), ...(answer.receipt ? { receipt: answer.receipt } : {}) };
    // Its end may have been observed before the plant's answer got here. What that is worth is added, its status is not taken back.
    await db.patch(operations, o.id, kept);
    o = { ...o, ...kept };
    const code = answer.error?.code, said = answer.error?.message;
    if (answer.outcome === "succeeded") {
      const status = answer.value!.status;
      if (status === "completed") o = await advance(db, o, "executed");
      else if (status === "accepted") o = await advance(db, o, "acknowledged");
      else if (status === "failed") o = await advance(db, o, "failed", { detail: `It says it tried and could not: ${answer.value!.error?.message ?? "no reason given"}` });
      else await step(db, o.id, "sent", "facility", { detail: "It confirms nothing; only what it reports will show." });
    } else if (answer.outcome === "refused" || code === "FORBIDDEN" || code === "UNAUTHORIZED") o = await advance(db, o, "refused", { detail: said ?? "Not permitted." });
    // Answers that say nothing was done. `UNAVAILABLE` is this application's host: it could not reach the plant at all.
    else if (answer.outcome === "failed" && (code!.startsWith("physical.") || ["NOT_FOUND", "INVALID_INPUT", "UNAVAILABLE"].includes(code!))) o = await advance(db, o, "failed", { detail: `Nothing was done: ${said}` });
    else o = await advance(db, o, "unknown", { detail: said ?? "The plant did not answer." });
    o = await verify(db, o);
    return { operation: o.id, status: o.status, ...(o.detail ? { detail: o.detail } : {}) };
  },
});

/** From what was seen, through who asked and who agreed, to what was seen of it. Each is on record by itself. */
export const read = app.query({
  access: "facility.read",
  capability: { name: "operations.read", description: "One operation: why it was asked, who agreed, what was done, and how anyone knows." },
  args: { operation: s.string() },
  returns: s.object({ operation: s.doc(operations), steps: s.array(s.doc(operationSteps)), evidence: s.array(s.doc(observations)), verifiedBy: s.nullable(s.doc(observations)) }),
  handler: async (ctx, { operation }) => {
    const o = (await ctx.db.get(operations, operation)) ?? fail("NOT_FOUND", "No such request.");
    const evidence = [];
    for (const id of o.evidence) { const e = await ctx.db.get(observations, id); if (e) evidence.push(e); }
    return { operation: o, evidence, steps: await ctx.db.find(operationSteps, { operation }, { orderBy: [{ field: "n", direction: "asc" }] }), verifiedBy: o.verifiedFrom ? await ctx.db.get(observations, o.verifiedFrom) : null };
  },
});
