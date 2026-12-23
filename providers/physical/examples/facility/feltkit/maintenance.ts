/** Work on equipment, the issues it comes from, and what was made of what was seen. */
import { fail, s } from "@feltdb/feltkit";
import { app, assets, interpretations, issues, maintenance, observations } from "./app.js";
import { mustAsset, now } from "./_shared.js";

/** Evidence names observations this application has, of this asset. What no one observed is not evidence. */
async function checkEvidence(db: any, asset: string, evidence: string[]) {
  for (const id of evidence) {
    const o = await db.get(observations, id);
    if (!o || o.asset !== asset) fail("INVALID_ARGUMENT", `${id} is not an observation of this asset.`);
  }
}
const origin = { onBehalfOf: s.optional(s.string()), via: s.optional(s.string()) };

/** `key` makes asking again the same request. */
export const request = app.mutation({
  access: "maintenance.request",
  capability: { name: "maintenance.request", description: "Ask for maintenance of an asset." },
  args: { asset: s.string(), title: s.string({ minLength: 3 }), detail: s.optional(s.string()), evidence: s.optional(s.array(s.string())), key: s.optional(s.string()), onBehalfOf: s.optional(s.string()) },
  returns: s.string(),
  handler: async (ctx, { evidence = [], ...request }) => {
    const [known] = request.key ? await ctx.db.find(maintenance, { key: request.key }) : [];
    if (known) return known.id;
    await mustAsset(ctx.db, request.asset);
    await checkEvidence(ctx.db, request.asset, evidence);
    return ctx.db.insert(maintenance, { ...request, evidence, status: "open", requestedBy: ctx.auth.requirePrincipal().id, requestedAt: now() });
  },
});

export const finish = app.mutation({
  access: "maintenance.write",
  args: { id: s.string(), outcome: s.string({ minLength: 1 }) }, returns: s.null(),
  handler: async (ctx, { id, outcome }) => {
    const found = (await ctx.db.get(maintenance, id)) ?? fail("NOT_FOUND", "No such request.");
    if (found.status === "open") await ctx.db.patch(maintenance, id, { status: "done", doneBy: ctx.auth.requirePrincipal().id, doneAt: now(), outcome });
    return null;
  },
});

export const closeIssue = app.mutation({
  access: "issues.write",
  args: { id: s.string(), why: s.string({ minLength: 3 }) }, returns: s.null(),
  handler: async (ctx, { id, why }) => {
    const issue = (await ctx.db.get(issues, id)) ?? fail("NOT_FOUND", "No such issue.");
    if (issue.open) await ctx.db.patch(issues, id, { open: undefined, closedAt: now(), closedBy: ctx.auth.requirePrincipal().id, closing: why });
    return null;
  },
});

/**
 * Records what someone makes of observations. It changes nothing else: not what was observed, not an issue, not what is
 * wanted of the equipment.
 */
export const interpret = app.mutation({
  access: "interpretations.write",
  args: { key: s.string(), asset: s.string(), kind: s.enum(["anomaly", "explanation", "recommendation", "assessment"]), summary: s.string({ minLength: 3, maxLength: 2000 }), evidence: s.array(s.string(), { minItems: 1 }), ...origin },
  returns: s.string(),
  handler: async (ctx, said) => {
    const [known] = await ctx.db.find(interpretations, { key: said.key });
    if (known) return known.id;
    await mustAsset(ctx.db, said.asset);
    await checkEvidence(ctx.db, said.asset, said.evidence);
    return ctx.db.insert(interpretations, { ...said, by: ctx.auth.requirePrincipal().id, at: now() });
  },
});
