/** Taking events: read some, store them with how far we got in one transaction, and only then say so by reading on. */
import type { ResourceEvent } from "@appport/physical";
import { physicalClient } from "@appport/physical/client";
import { s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app, commands, happenings, positions } from "./app.js";

const FEED = "physical";

export const take = app.action({
  access: "ingest.run", visibility: "service",
  args: { waitMs: s.number() },
  handler: async (ctx, { waitMs }): Promise<number> => {
    const cursor = await ctx.runQuery(api.ingest.position, {});
    const page = await physicalClient(ctx.integrations.invoke).events({ waitMs, ...(cursor ? { cursor } : {}) });
    if (page.events.length) await ctx.runMutation(api.ingest.store, { events: page.events, cursor: page.cursor });
    return page.events.length;
  },
});

export const position = app.query({ access: "ingest.run", visibility: "internal", handler: async (ctx): Promise<string | null> => (await ctx.db.find(positions, { feed: FEED }))[0]?.cursor ?? null });

export const store = app.mutation({
  access: "ingest.run", visibility: "internal",
  args: { events: s.array(s.unknown()), cursor: s.string() },
  handler: async (ctx, { events, cursor }) => {
    for (const e of events as ResourceEvent[]) {
      // Handed over again after a crash: already stored.
      if ((await ctx.db.find(happenings, { eventId: e.id })).length) continue;
      await ctx.db.insert(happenings, { eventId: e.id, resource: e.resource, type: e.type, at: e.at, data: e.data, provenance: e.provenance });
      if (!e.type.startsWith("invocation.")) continue;
      // The late end of something we asked for.
      const [command] = await ctx.db.find(commands, { invocation: String(e.data.invocationId) });
      if (command && ["requested", "accepted", "unknown"].includes(command.status)) await ctx.db.patch(commands, command.id, { status: e.type === "invocation.completed" ? "completed" : "failed", endedAt: e.receivedAt });
    }
    const [position] = await ctx.db.find(positions, { feed: FEED });
    if (position) await ctx.db.patch(positions, position.id, { cursor });
    else await ctx.db.insert(positions, { feed: FEED, cursor });
  },
});
