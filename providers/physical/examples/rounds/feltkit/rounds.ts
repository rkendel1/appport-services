import { fail, s } from "@feltdb/feltkit";
import { app, checks, slowdowns } from "./app.js";

/** Reads a machine and keeps what it said as this round's evidence. */
export const check = app.mutation({
  access: "rounds.write",
  args: { resource: s.string(), key: s.string() },
  handler: async (ctx, { resource, key }) => {
    const answer = await ctx.capabilities.invoke("physical.resources.state", { resource }, { idempotencyKey: key });
    if (answer.outcome !== "succeeded") fail("UNAVAILABLE", "The machine could not be read.");
    const state = answer.value as { availability: string; properties: Record<string, unknown> };
    await ctx.db.insert(checks, { resource, by: ctx.auth.requirePrincipal().id, at: new Date().toISOString(), availability: state.availability, readings: state.properties });
    return state;
  },
});

/** Slows a pump to a walk. `key` is the inspector's one press of the button: repeating it does not repeat the act. */
export const slow = app.mutation({
  access: "rounds.write",
  args: { resource: s.string(), key: s.string() },
  handler: async (ctx, { resource, key }) => {
    const answer = await ctx.capabilities.invoke("physical.actuate", { resource, capability: "setSpeed", input: { rpm: 300 } }, { idempotencyKey: key });
    // The provider says when it cannot tell whether the machine acted; that is not a failure to be retried.
    const unsure = answer.outcome === "unknown" || (answer.outcome === "failed" && (answer.error.details as { reason?: string } | undefined)?.reason === "EFFECT_OUTCOME_UNKNOWN");
    const outcome = unsure ? "unknown" : answer.outcome;
    const detail = answer.outcome === "failed" || answer.outcome === "refused" ? answer.error.code : undefined;
    const [known] = await ctx.db.find(slowdowns, { key });
    if (known) await ctx.db.patch(slowdowns, known.id, { outcome, ...(detail ? { detail } : {}) });
    else await ctx.db.insert(slowdowns, { key, resource, by: ctx.auth.requirePrincipal().id, outcome, ...(detail ? { detail } : {}) });
    return { outcome, answer: answer as unknown as Record<string, unknown> };
  },
});

export const list = app.query({ access: "rounds.read", handler: async (ctx) => ({ checks: await ctx.db.find(checks, {}), slowdowns: await ctx.db.find(slowdowns, {}) }) });
