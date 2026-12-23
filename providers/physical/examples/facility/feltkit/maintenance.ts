import { fail, s } from "@feltdb/feltkit";
import { app, assets, maintenance } from "./app.js";

export const request = app.mutation({
  access: "maintenance.request",
  capability: { name: "maintenance.request", description: "Ask for maintenance of an asset." },
  args: { asset: s.string(), title: s.string({ minLength: 3 }) },
  returns: s.string(),
  handler: async (ctx, { asset, title }) => {
    if (!(await ctx.db.get(assets, asset))) fail("NOT_FOUND", "No such asset.");
    return ctx.db.insert(maintenance, { asset, title, status: "open", requestedBy: ctx.auth.requirePrincipal().id, requestedAt: new Date().toISOString() });
  },
});

export const finish = app.mutation({
  access: "maintenance.write",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const found = (await ctx.db.get(maintenance, id)) ?? fail("NOT_FOUND", "No such request.");
    if (found.status === "open") await ctx.db.patch(maintenance, id, { status: "done", doneBy: ctx.auth.requirePrincipal().id, doneAt: new Date().toISOString() });
  },
});
