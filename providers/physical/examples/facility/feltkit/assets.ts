/** Physical assets: registering one, putting a label on it, and what someone who scans that label sees. */
import { newTagToken, parseIdentifier } from "@appport/physical/identity";
import { fail, s } from "@feltdb/feltkit";
import { app, assets, maintenance, tags } from "./app.js";

export const register = app.mutation({
  access: "assets.write",
  args: { name: s.string({ minLength: 1 }), kind: s.enum(["equipment", "space", "object"]), in: s.optional(s.string()), resource: s.optional(s.string()), note: s.optional(s.string()) },
  handler: async (ctx, asset) => {
    if (asset.in && (await ctx.db.get(assets, asset.in))?.kind !== "space") fail("INVALID_ARGUMENT", "An asset is in a registered space.");
    return ctx.db.insert(assets, asset);
  },
});

/** A new label to print for an asset. The token says nothing about it. */
export const printLabel = app.mutation({
  access: "assets.write",
  args: { asset: s.string() },
  handler: async (ctx, { asset }) => {
    if (!(await ctx.db.get(assets, asset))) fail("NOT_FOUND", "No such asset.");
    const token = newTagToken((n) => crypto.getRandomValues(new Uint8Array(n)));
    await ctx.db.insert(tags, { key: `tag:${token}`, asset, attachedBy: ctx.auth.requirePrincipal().id, attachedAt: new Date().toISOString() });
    return token;
  },
});

/** Puts something already on the object (an NFC tag, a manufacturer's code) to use as its label. */
export const attachTag = app.mutation({
  access: "assets.write",
  args: { asset: s.string(), scanned: s.string() },
  handler: async (ctx, { asset, scanned }) => {
    const found = parseIdentifier(scanned) ?? fail("INVALID_ARGUMENT", "That is not a label, an NFC serial number or a GS1 code.");
    if (!(await ctx.db.get(assets, asset))) fail("NOT_FOUND", "No such asset.");
    const [taken] = await ctx.db.find(tags, { key: found.key });
    if (taken) fail("CONFLICT", "That label is already on an asset.");
    await ctx.db.insert(tags, { key: found.key, asset, attachedBy: ctx.auth.requirePrincipal().id, attachedAt: new Date().toISOString() });
    return found.key;
  },
});

/**
 * What a scan leads to. The label says which asset; who is asking says what they see: a visitor its name, someone who
 * maintains it its history. Reading a label authorizes nothing.
 */
export const scan = app.query({
  access: "assets.read",
  capability: { name: "assets.scan", description: "The asset a scanned QR code or NFC tag is on, with its maintenance history if the caller may read that." },
  args: { scanned: s.string() },
  returns: s.nullable(s.object({ asset: s.doc(assets), space: s.nullable(s.string()), history: s.nullable(s.array(s.doc(maintenance))) })),
  handler: async (ctx, { scanned }) => {
    const key = parseIdentifier(scanned)?.key;
    const [tag] = key ? await ctx.db.find(tags, { key }) : [];
    const asset = tag && (await ctx.db.get(assets, tag.asset));
    if (!asset) return null;
    const space = asset.in ? await ctx.db.get(assets, asset.in) : null;
    return {
      asset, space: space?.name ?? null,
      history: ctx.auth.has("maintenance.read") ? (await ctx.db.find(maintenance, { asset: asset.id })).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1)) : null,
    };
  },
});

export const list = app.query({ access: "assets.read", handler: (ctx) => ctx.db.find(assets, {}) });

/** What is in a space, for spaces.ts. */
export const contents = app.query({
  access: "assets.read", visibility: "internal",
  args: { space: s.string() },
  handler: async (ctx, { space }) => {
    const found = await ctx.db.get(assets, space);
    if (found?.kind !== "space") fail("NOT_FOUND", "No such space.");
    const inside = await ctx.db.find(assets, { in: space });
    const open = ctx.auth.has("maintenance.read") ? await ctx.db.find(maintenance, { status: "open" }) : [];
    return { space: found, inside, open: open.filter((m) => m.asset === space || inside.some((a) => a.id === m.asset)) };
  },
});
