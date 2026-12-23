/**
 * For whom EVE may ask here. Org EVE says who it acts for; who that is in this facility, and what they may have done
 * through EVE, is this application's to say. Nobody is until someone who may says so, whatever their role is over there.
 *
 * What EVE itself may do is its role (app.ts). This narrows it to the person; it adds nothing.
 */
import { fail, s } from "@feltdb/feltkit";
import { app, correspondents } from "./app.js";

const may = s.array(s.enum(["read", "request"]));

export const allow = app.mutation({
  access: "correspondents.write",
  args: { person: s.string({ minLength: 1 }), name: s.string({ minLength: 1 }), may }, returns: s.null(),
  handler: async (ctx, { person, ...rest }) => {
    const by = ctx.auth.requirePrincipal().id;
    const [known] = await ctx.db.find(correspondents, { person });
    if (known) await ctx.db.patch(correspondents, known.id, { ...rest, by });
    else await ctx.db.insert(correspondents, { person, ...rest, by });
    return null;
  },
});

/** Asked by the connector for each thing EVE asks, before it is done. */
export const admit = app.query({
  access: "correspondents.check",
  args: { person: s.string(), to: s.enum(["read", "request"]) }, returns: s.object({ name: s.string() }),
  handler: async (ctx, { person, to }) => {
    const [known] = await ctx.db.find(correspondents, { person });
    if (!known?.may.includes(to)) fail("FORBIDDEN", `This facility does not let ${person} ${to} through EVE.`);
    return { name: known!.name };
  },
});
