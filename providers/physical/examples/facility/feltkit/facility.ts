/** What is known of the facility, with what each part of it is worth. Observed, wanted and believed are given apart. */
import type { Resource } from "@appport/physical";
import { fail, s } from "@feltdb/feltkit";
import { app, assets, desired, interpretations, issues, maintenance, observations, operations, resources, vendors } from "./app.js";
import { aboutOf, feedOf, knowledge, latestFirst, mustAsset, observedOf, resourceOf } from "./_shared.js";

const knowledgeShape = s.object({
  standing: s.enum(["current", "stale", "unknown"]), why: s.optional(s.string()), availability: s.string(), availabilityAt: s.nullable(s.string()), lastObservedAt: s.nullable(s.string()),
  readings: s.record(s.object({ value: s.unknown(), unit: s.optional(s.string()), at: s.string(), receivedAt: s.string(), observation: s.string() })),
});
const wantedShape = s.array(s.object({ property: s.string(), value: s.unknown(), outcome: s.string(), setBy: s.string(), setAt: s.string(), operation: s.string() }));
const wantedOf = async (db: any, resource: string) => (await db.find(desired, { resource })).map(({ property, value, outcome, setBy, setAt, operation }: any) => ({ property, value, outcome, setBy, setAt, operation }));

export const overview = app.query({
  access: "facility.read",
  capability: { name: "facility.overview", description: "Every facility, room and piece of equipment: what was last observed of each and what that is worth now, what is wanted of it, and what is open." },
  returns: s.object({
    plant: s.object({ heardAt: s.nullable(s.string()), problem: s.nullable(s.string()), missed: s.number() }),
    assets: s.array(s.object({ asset: s.doc(assets), resource: s.nullable(s.string()), observed: s.nullable(knowledgeShape), desired: wantedShape, openIssues: s.number(), openMaintenance: s.number(), pendingOperations: s.number() })),
    /** Connected in the plant, and not yet anything here. */
    unassigned: s.array(s.object({ resource: s.string(), name: s.string(), type: s.string() })),
  }),
  handler: async (ctx) => {
    const { db } = ctx;
    const feed = await feedOf(db);
    const open = (await db.find(issues, {})).filter((i) => i.open), work = await db.find(maintenance, { status: "open" }), waiting = await db.find(operations, { status: "pending_approval" });
    const all = [], taken = new Set<string>();
    for (const asset of await db.find(assets, {})) {
      const resource = (await resourceOf(db, asset.id)) ?? null;
      if (resource) taken.add(resource);
      const count = (rows: Array<{ asset?: string }>) => rows.filter((r) => r.asset === asset.id).length;
      all.push({ asset, resource, observed: resource ? knowledge(await observedOf(db, resource), feed) : null, desired: resource ? await wantedOf(db, resource) : [], openIssues: count(open), openMaintenance: count(work), pendingOperations: count(waiting) });
    }
    const unassigned = (await db.find(resources, { gone: false })).filter((r) => !taken.has(r.resource) && Object.keys((r.about as unknown as Resource).properties).length).map((r) => ({ resource: r.resource, name: String(r.about.name), type: String(r.about.type) }));
    return { plant: { heardAt: feed?.aliveAt ?? null, problem: feed ? feed.problem ?? null : "Nothing is taking observations.", missed: feed?.dropped ?? 0 }, assets: all, unassigned };
  },
});

/** One asset, whole: what it is and is in, what was seen, wanted, asked, done and thought. */
export const detail = app.query({
  access: "facility.read",
  capability: { name: "facility.asset", description: "One asset: where it is and what is in it, its observed state and what that is worth, what is wanted of it, its operations and their capability schemas, issues, maintenance and interpretations." },
  args: { asset: s.string() },
  returns: s.object({
    asset: s.doc(assets), place: s.array(s.object({ id: s.string(), name: s.string(), kind: s.string() })), parts: s.array(s.object({ id: s.string(), name: s.string(), kind: s.string() })),
    servicedBy: s.nullable(s.doc(vendors)), resource: s.nullable(s.string()), observed: s.nullable(knowledgeShape), desired: wantedShape,
    capabilities: s.array(s.object({ name: s.string(), description: s.string(), effect: s.string(), agents: s.boolean(), input: s.record(s.unknown()) })),
    issues: s.array(s.doc(issues)), maintenance: s.array(s.doc(maintenance)), operations: s.array(s.doc(operations)), interpretations: s.array(s.doc(interpretations)),
  }),
  handler: async (ctx, { asset: id }) => {
    const { db } = ctx;
    const asset = await mustAsset(db, id);
    const brief = ({ id, name, kind }: { id: string; name: string; kind: string }) => ({ id, name, kind });
    const place = [];
    for (let at = asset.in; at; ) { const p = await db.get(assets, at); if (!p) break; place.unshift(brief(p)); at = p.in; }
    const resource = (await resourceOf(db, id)) ?? null;
    const about = resource ? ((await aboutOf(db, resource))?.about as unknown as Resource | undefined) : undefined;
    return {
      asset, place, parts: (await db.find(assets, { in: id })).map(brief), servicedBy: asset.servicedBy ? await db.get(vendors, asset.servicedBy) : null, resource,
      observed: resource ? knowledge(await observedOf(db, resource), await feedOf(db)) : null, desired: resource ? await wantedOf(db, resource) : [],
      capabilities: (about?.capabilities ?? []).map((c) => ({ name: c.name, description: c.description, effect: c.effect, agents: c.agents, input: c.input })),
      issues: latestFirst(await db.find(issues, { asset: id }), (i) => i.openedAt), maintenance: latestFirst(await db.find(maintenance, { asset: id }), (m) => m.requestedAt),
      operations: latestFirst(await db.find(operations, { asset: id }), (o) => o.requestedAt).slice(0, 50), interpretations: latestFirst(await db.find(interpretations, { asset: id }), (i) => i.at).slice(0, 50),
    };
  },
});

/** What was observed of an asset, newest first by when it happened, each with where it is from and when it got here. */
export const history = app.query({
  access: "facility.read",
  capability: { name: "facility.history", description: "What was observed of an asset, newest first. Each observation has an id to give as evidence." },
  args: { asset: s.string(), type: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })) },
  returns: s.array(s.doc(observations)),
  handler: async (ctx, { asset, type, limit }) => {
    if (!(await ctx.db.get(assets, asset))) fail("NOT_FOUND", "No such asset.");
    return ctx.db.find(observations, { asset, ...(type ? { type } : {}) }, { orderBy: [{ field: "at", direction: "desc" }], limit: limit ?? 50 });
  },
});

/** What waits for someone to agree or refuse. */
export const waiting = app.query({ access: "facility.read", returns: s.array(s.doc(operations)), handler: async (ctx) => latestFirst(await ctx.db.find(operations, { status: "pending_approval" }), (o) => o.requestedAt) });
