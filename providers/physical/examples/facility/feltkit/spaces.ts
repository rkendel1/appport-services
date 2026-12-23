/** A room as one thing: what is in it, which of that is connected and how it is, and what is waiting to be done. */
import { physicalClient } from "@appport/physical/client";
import { resourceStateSchema } from "@appport/physical/contract";
import { s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app, assets, maintenance } from "./app.js";

/** Context for a person or an agent. It says what can be done there, not that the reader may do it. */
export const context = app.action({
  access: "equipment.read",
  capability: { name: "spaces.context", description: "A room or area: its assets, its connected equipment with current state and capabilities, and open maintenance." },
  args: { space: s.string() },
  returns: s.object({
    space: s.doc(assets), assets: s.array(s.doc(assets)), openMaintenance: s.array(s.doc(maintenance)),
    equipment: s.array(s.object({
      resource: s.string(), name: s.string(), type: s.string(), state: resourceStateSchema,
      capabilities: s.array(s.object({ name: s.string(), description: s.string(), effect: s.string(), agents: s.boolean() })),
    })),
  }),
  handler: async (ctx, { space }) => {
    const found = await ctx.runQuery(api.assets.contents, { space });
    const physical = physicalClient(ctx.integrations.invoke);
    const connected = found.space.resource ? (await physical.list({ location: found.space.resource })).items : [];
    const equipment = await Promise.all(connected.map(async (r) => ({
      resource: r.id, name: r.name, type: r.type,
      state: await physical.state(r.id),
      capabilities: r.capabilities.map(({ name, description, effect, agents }) => ({ name, description, effect, agents })),
    })));
    return { space: found.space, assets: found.inside, equipment, openMaintenance: found.open };
  },
});
