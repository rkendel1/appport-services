/** Connected equipment: what it is doing, what it can do, and asking it to. */
import { invocationId } from "@appport/physical/invocation";
import { resourceSchema, resourceStateSchema } from "@appport/physical/contract";
import { physicalClient } from "@appport/physical/client";
import { isFeltKitError, s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app, commands, happenings } from "./app.js";

/** A connected resource as the caller may see it: what it is, what it last said, and what it offers. */
export const look = app.action({
  access: "equipment.read",
  capability: { name: "equipment.look", description: "A connected resource's description, current readings, availability and capabilities." },
  args: { resource: s.string() },
  returns: s.object({ about: resourceSchema, state: resourceStateSchema }),
  handler: async (ctx, { resource }) => {
    const physical = physicalClient(ctx.integrations.invoke);
    const [about, state] = await Promise.all([physical.get(resource), physical.state(resource)]);
    return { about, state };
  },
});

/** Everything connected, for whoever registers assets. */
export const connected = app.action({ access: "equipment.read", handler: async (ctx) => (await physicalClient(ctx.integrations.invoke).list({ limit: 200 })).items });

export const activity = app.query({
  access: "equipment.read",
  args: { resource: s.string() },
  handler: async (ctx, { resource }) => ({
    events: (await ctx.db.find(happenings, { resource })).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 20),
    commands: (await ctx.db.find(commands, { resource })).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1)).slice(0, 20),
  }),
});

/**
 * Asks a resource to do something physical. The request is stored first, so whatever happens next there is a record to
 * attach the result to; its id is the idempotency key, so this request can act at most once.
 */
export const operate = app.action({
  access: "equipment.operate",
  capability: { name: "equipment.operate", description: "Runs an actuation capability of a connected resource. Changes physical state." },
  args: { resource: s.string(), capability: s.string(), input: s.record(s.unknown()) },
  returns: s.object({ id: s.string(), status: s.enum(["sent", "accepted", "completed", "failed", "refused", "unknown"]), reason: s.optional(s.string()) }),
  handler: async (ctx, { resource, capability, input }) => {
    const key = crypto.randomUUID();
    const invocation = invocationId({ principalId: ctx.auth.requirePrincipal().id, idempotencyKey: key, resource, capability });
    const id = await ctx.runMutation(api.commands.requested, { resource, capability, input, invocation });
    try {
      const result = await physicalClient(ctx.integrations.invoke).actuate(resource, capability, input, key);
      await ctx.runMutation(api.commands.ended, { invocation, status: result.status === "sent" ? "accepted" : result.status, ...(result.error ? { detail: result.error.message } : {}) });
      return { id, status: result.status };
    } catch (error) {
      if (!isFeltKitError(error)) throw error;
      const status = error.code === "OUTCOME_UNKNOWN" ? "unknown" as const : "refused" as const;
      await ctx.runMutation(api.commands.ended, { invocation, status, detail: error.message });
      return { id, status, reason: error.message };
    }
  },
});
