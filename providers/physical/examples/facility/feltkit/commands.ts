/** The record of what was asked of equipment. Written only by equipment.ts and ingest.ts. */
import { fail, s } from "@feltdb/feltkit";
import { app, commands } from "./app.js";

export const requested = app.mutation({
  access: "equipment.operate", visibility: "internal",
  args: { resource: s.string(), capability: s.string(), input: s.record(s.unknown()), invocation: s.string() },
  handler: (ctx, request) => ctx.db.insert(commands, { ...request, requestedBy: ctx.auth.requirePrincipal().id, requestedAt: new Date().toISOString(), status: "requested" }),
});

/** An ending is final; what was only accepted or unknown can still get one. */
export const ended = app.mutation({
  access: "equipment.operate", visibility: "internal",
  args: { invocation: s.string(), status: s.enum(["accepted", "completed", "failed", "refused", "unknown"]), detail: s.optional(s.string()) },
  handler: async (ctx, { invocation, status, detail }) => {
    const [command] = await ctx.db.find(commands, { invocation });
    if (!command) fail("NOT_FOUND", "No such request.");
    if (!["requested", "accepted", "unknown"].includes(command.status)) return;
    await ctx.db.patch(commands, command.id, { status, ...(detail ? { detail } : {}), endedAt: new Date().toISOString() });
  },
});
