/**
 * Taking what the plant observed into this application's own record, in a job that continues itself.
 *
 * Delivery is at least once. The plant hands an event over again until this application says how far it got, and it says so
 * only with the cursor stored in the same transaction as the events: a crash anywhere before that brings them again, and
 * `eventId` recognises those already stored. Some things are never handed over (a reading while the plant's host was
 * down): those are made up for by reading the state and recording what differs, marked `reconciled`.
 */
import type { Resource, ResourceEvent, ResourceState } from "@appport/physical";
import { s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app, desired, feeds, observations, observed, operations, resources } from "./app.js";
import { advance, IN_FLIGHT, judge, openIssue, same, step, verify } from "./_outcomes.js";
import { assetOn, FEED, feedOf, now, observedOf, silentSeconds } from "./_shared.js";
import { plant, written } from "./plant.js";

const RUN_MS = 15_000;
const WAIT_MS = 2_000;
const RECONCILE_MS = 15_000;
/** One feed has one consumer. A run that is no longer the feed's stops at its next write. */
const mine = async (db: any, run: string) => { const feed = await feedOf(db); return feed && feed.run === run ? feed : null; };

/** Starts taking observations, or, when the job that did has died, starts again. Harmless to call at any time. */
export const start = app.mutation({
  access: "observations.record",
  args: {}, returns: s.boolean(),
  handler: async (ctx) => {
    const feed = await feedOf(ctx.db);
    if (feed && Date.now() - Date.parse(feed.aliveAt) < silentSeconds() * 1000) return false;
    const run = await ctx.crypto.token(16), by = ctx.auth.requirePrincipal().id;
    if (feed) await ctx.db.patch(feeds, feed.id, { run, startedBy: by, aliveAt: now() });
    else await ctx.db.insert(feeds, { feed: FEED, run, startedBy: by, cursor: null, aliveAt: now(), reconciledAt: null, dropped: 0 });
    await ctx.afterCommit.jobs.enqueue("observe", { run });
    return true;
  },
});

export const run = app.action({
  access: "observations.record",
  args: { run: s.string() }, returns: s.null(),
  handler: async (ctx, { run }): Promise<null> => {
    const until = Date.now() + RUN_MS;
    const invoke = plant(ctx);
    let calls = 0;
    const ask = async (name: string, input: Record<string, unknown>) => {
      const answer = await invoke(name, input, { idempotencyKey: `observe:${ctx.requestId}:${calls++}` });
      if (answer.outcome === "succeeded") return { value: answer.value as any, principal: answer.receipt?.principalId ?? undefined };
      throw Object.assign(new Error(answer.outcome), { said: answer.outcome === "unknown" ? "no answer" : answer.error.code });
    };
    let problem: string | undefined;
    try {
      while (Date.now() < until) {
        const at = await ctx.runQuery(api.observe.position, { run });
        if (!at) return null;
        if (at.reconcile) {
          const { value, principal } = await ask("physical.resources.list", { limit: 100 });
          const items = value.items as Resource[];
          const states: ResourceState[] = [];
          for (const r of items) if (Object.keys(r.properties).length) states.push((await ask("physical.resources.state", { resource: r.id })).value);
          await written(ctx, api.observe.reconcile, { run, items, states, ...(principal ? { principal } : {}) });
        }
        const { value: page } = await ask("physical.events.read", { waitMs: WAIT_MS, limit: 100, ...(at.cursor ? { cursor: at.cursor } : {}) });
        if (!(await written(ctx, api.observe.store, { run, from: at.cursor, cursor: page.cursor, events: page.events, dropped: page.dropped }))) return null;
      }
    } catch (error) { problem = (error as { said?: string }).said ?? "an error in this application"; if (!(error as { said?: string }).said) ctx.log.error("observe: " + String(error)); }
    await written(ctx, api.observe.next, { run, ...(problem ? { problem } : {}) });
    return null;
  },
});

export const position = app.query({
  access: "observations.record", visibility: "internal",
  args: { run: s.string() },
  returns: s.nullable(s.object({ cursor: s.nullable(s.string()), reconcile: s.boolean() })),
  handler: async (ctx, { run }) => {
    const feed = await mine(ctx.db, run);
    if (!feed) return null;
    let due = !feed.reconciledAt || Boolean(feed.problem) || Date.now() - Date.parse(feed.reconciledAt) > RECONCILE_MS;
    for (const status of ["dispatched", "acknowledged", "executed"] as const) for (const o of await ctx.db.find(operations, { status })) if (!o.endedAt && o.verifyBy && o.verifyBy < now()) due = true;
    return { cursor: feed.cursor, reconcile: due };
  },
});

/** Every reading, whichever way it came, becomes knowledge here. A newer one replaces; an older one is kept and changes nothing. */
async function reading(db: any, seen: { resource: string; asset: string | undefined; values: Record<string, { value: unknown; unit?: string }>; at: string; receivedAt: string; provenance: Record<string, unknown>; source: "event" | "reconciled"; eventId: string; awaited: boolean }) {
  const known = await observedOf(db, seen.resource);
  const fresh = Object.entries(seen.values).filter(([name]) => !known?.readings[name] || known.readings[name]!.at < seen.at);
  const news = fresh.filter(([name, r]) => !known?.readings[name] || !same(known.readings[name]!.value, r.value));
  const late = !fresh.length;
  // Said before, or older than what is known and no different: nothing to keep.
  if (late && seen.source === "reconciled") return;
  let id: string | undefined;
  if (news.length || seen.awaited || (late && Object.entries(seen.values).some(([name, r]) => !same(known!.readings[name]!.value, r.value)))) {
    id = await db.insert(observations, { eventId: seen.eventId, resource: seen.resource, ...(seen.asset ? { asset: seen.asset } : {}), type: "state.reported", source: seen.source, at: seen.at, receivedAt: seen.receivedAt, recordedAt: now(), late, data: { properties: Object.fromEntries(Object.entries(seen.values).map(([n, r]) => [n, r.value])) }, provenance: seen.provenance });
  }
  if (late) return;
  const changedNow = new Set((seen.awaited ? fresh : news).map(([n]) => n));
  const readings = { ...known?.readings };
  for (const [name, r] of fresh) readings[name] = { value: r.value, ...(r.unit ? { unit: r.unit } : {}), at: seen.at, receivedAt: seen.receivedAt, observation: changedNow.has(name) ? id! : known!.readings[name]!.observation };
  if (known) await db.patch(observed, known.id, { readings, confirmedAt: now() });
  else await db.insert(observed, { resource: seen.resource, availability: "unknown", availabilityAt: null, availabilityFrom: null, readings, confirmedAt: now() });
  for (const d of await db.find(desired, { resource: seen.resource })) {
    const got = seen.values[d.property];
    if (!got || !["achieved", "drifted"].includes(d.outcome) || seen.at < d.setAt) continue;
    const holds = same(got.value, d.value);
    if (holds === (d.outcome === "achieved")) continue;
    await db.patch(desired, d.id, { outcome: holds ? "achieved" : "drifted", judgedAt: now(), ...(id ? { judgedFrom: id } : {}) });
    if (!holds) await openIssue(db, { ...(seen.asset ? { asset: seen.asset } : {}), resource: seen.resource, kind: `drift:${d.property}`, summary: `${d.property} was ${JSON.stringify(d.value)} as wanted and is now ${JSON.stringify(got.value)}.`, evidence: id ? [id] : [] });
  }
}

async function availability(db: any, seen: { resource: string; asset: string | undefined; to: string; from?: unknown; at: string | null; eventId: string; provenance: Record<string, unknown>; receivedAt: string; source: "event" | "reconciled" }) {
  const known = await observedOf(db, seen.resource);
  const late = Boolean(known?.availabilityAt && seen.at && known.availabilityAt > seen.at);
  if (known?.availability === seen.to && seen.source === "reconciled") return void (await db.patch(observed, known.id, { confirmedAt: now() }));
  const id = await db.insert(observations, { eventId: seen.eventId, resource: seen.resource, ...(seen.asset ? { asset: seen.asset } : {}), type: "availability.changed", source: seen.source, at: seen.at ?? seen.receivedAt, receivedAt: seen.receivedAt, recordedAt: now(), late, data: { from: seen.from ?? known?.availability ?? "unknown", to: seen.to }, provenance: seen.provenance });
  if (late) return;
  const patch = { availability: seen.to, availabilityAt: seen.at ?? seen.receivedAt, availabilityFrom: id, confirmedAt: now() };
  if (known) await db.patch(observed, known.id, patch);
  else await db.insert(observed, { resource: seen.resource, readings: {}, ...patch });
}

const inFlight = async (db: any, resource: string) => (await db.find(operations, { resource })).filter((o: any) => IN_FLIGHT.includes(o.status));

export const store = app.mutation({
  access: "observations.record", visibility: "internal",
  args: { run: s.string(), from: s.nullable(s.string()), cursor: s.string(), events: s.array(s.unknown()), dropped: s.number() }, returns: s.boolean(),
  handler: async (ctx, { run, from, cursor, events, dropped }) => {
    const { db } = ctx;
    const feed = await mine(db, run);
    if (!feed || feed.cursor !== from) return false;
    const touched = new Set<string>();
    for (const e of events as ResourceEvent[]) {
      if ((await db.find(observations, { eventId: e.id })).length) continue;
      const asset = await assetOn(db, `resource:${e.resource}`);
      const common = { resource: e.resource, asset, receivedAt: e.receivedAt, eventId: e.id, provenance: e.provenance as Record<string, unknown>, source: "event" as const };
      touched.add(e.resource);
      if (e.type === "state.reported") {
        const units = (await db.find(resources, { resource: e.resource }))[0]?.about.properties as Resource["properties"] | undefined;
        const values = Object.fromEntries(Object.entries(e.data.properties as Record<string, unknown>).map(([n, value]) => [n, { value, ...(units?.[n]?.unit ? { unit: units[n]!.unit } : {}) }]));
        await reading(db, { ...common, values, at: e.at, awaited: (await inFlight(db, e.resource)).some((o: any) => !o.endedAt) });
        continue;
      }
      if (e.type === "availability.changed") { await availability(db, { ...common, to: String(e.data.to), from: e.data.from, at: e.at }); continue; }
      const id = await db.insert(observations, { eventId: e.id, resource: e.resource, ...(asset ? { asset } : {}), type: e.type, source: "event", at: e.at, receivedAt: e.receivedAt, recordedAt: now(), late: false, data: e.data, provenance: e.provenance as Record<string, unknown> });
      if (e.type === "alarm.raised") await openIssue(db, { ...(asset ? { asset } : {}), resource: e.resource, kind: `alarm:${String(e.data.code)}`, summary: `It raised the alarm ${String(e.data.code)}.`, evidence: [id] });
      if (!e.type.startsWith("invocation.")) continue;
      // The late end of something this application asked for.
      const [operation] = await db.find(operations, { invocation: String(e.data.invocationId) });
      if (!operation) continue;
      if (!IN_FLIGHT.includes(operation.status) && operation.status !== "verified") { await step(db, operation.id, "late answer", "facility", { detail: String(e.data.status), observation: id }); continue; }
      await advance(db, operation, e.type === "invocation.completed" ? "executed" : "failed", { observation: id, endedAt: undefined, detail: e.type === "invocation.completed" ? "It answered late." : `It says it could not: ${(e.data.error as { message?: string })?.message ?? "no reason given"}` });
    }
    for (const resource of touched) for (const o of await inFlight(db, resource)) await verify(db, o);
    await db.patch(feeds, feed.id, { cursor, aliveAt: now(), dropped: feed.dropped + dropped, problem: undefined, problemSince: undefined, ...(dropped ? { reconciledAt: null } : {}) });
    return true;
  },
});

/** What the plant says is so now, for whatever was not heard. Then, what has run out of time. */
export const reconcile = app.mutation({
  access: "observations.record", visibility: "internal",
  args: { run: s.string(), items: s.array(s.unknown()), states: s.array(s.unknown()), principal: s.optional(s.string()) }, returns: s.null(),
  handler: async (ctx, { run, items, states, principal }) => {
    const { db } = ctx;
    const feed = await mine(db, run);
    if (!feed) return null;
    const there = new Set<string>();
    for (const r of items as Resource[]) {
      there.add(r.id);
      const [known] = await db.find(resources, { resource: r.id });
      const about = r as unknown as Record<string, unknown>;
      if (!known) await db.insert(resources, { resource: r.id, about, seenAt: now(), gone: false });
      else await db.patch(resources, known.id, { about, seenAt: now(), gone: false });
    }
    for (const r of await db.find(resources, { gone: false })) if (!there.has(r.resource)) await db.patch(resources, r.id, { gone: true });
    for (const state of states as ResourceState[]) {
      const asset = await assetOn(db, `resource:${state.resource}`);
      const awaited = (await inFlight(db, state.resource)).some((o: any) => !o.endedAt);
      const readings = Object.entries(state.properties);
      const provenance = { ...(readings[0]?.[1].provenance ?? {}), reconciled: true } as Record<string, unknown>;
      await availability(db, { resource: state.resource, asset, to: state.availability, at: state.availabilityAt, receivedAt: now(), eventId: `reconciled:${ctx.requestId}:${state.resource}`, provenance, source: "reconciled" });
      // Readings that were taken together are one observation.
      for (const at of new Set(readings.map(([, r]) => r.at))) {
        const together = readings.filter(([, r]) => r.at === at);
        await reading(db, { resource: state.resource, asset, at, receivedAt: together[0]![1].receivedAt, awaited, provenance: { ...together[0]![1].provenance, reconciled: true }, source: "reconciled", eventId: `reconciled:${ctx.requestId}:${state.resource}:${at}`, values: Object.fromEntries(together.map(([n, r]) => [n, { value: r.value, ...(r.unit ? { unit: r.unit } : {}) }])) });
      }
      for (const o of await inFlight(db, state.resource)) await verify(db, o);
    }
    await db.patch(feeds, feed.id, { reconciledAt: now(), aliveAt: now(), problem: undefined, problemSince: undefined, ...(principal ? { principal } : {}) });
    for (const status of ["dispatched", "acknowledged", "executed"] as const) for (const o of await db.find(operations, { status })) if (!o.endedAt && o.verifyBy && o.verifyBy < now()) await judge(db, o);
    for (const o of await db.find(operations, { status: "pending_approval" })) if (o.expiresAt && o.expiresAt < now()) { await db.patch(operations, o.id, { status: "expired", endedAt: now() }); await step(db, o.id, "expired", "facility", { detail: "Nobody decided in time." }); }
    return null;
  },
});

export const next = app.mutation({
  access: "observations.record", visibility: "internal",
  args: { run: s.string(), problem: s.optional(s.string()) }, returns: s.null(),
  handler: async (ctx, { run, problem }) => {
    const feed = await mine(ctx.db, run);
    if (!feed) return null;
    if (problem) await ctx.db.patch(feeds, feed.id, { problem, problemSince: feed.problemSince ?? now(), aliveAt: now() });
    await ctx.afterCommit.jobs.enqueue("observe", { run }, problem ? { runAt: new Date(Date.now() + 2000).toISOString() } : {});
    return null;
  },
});
