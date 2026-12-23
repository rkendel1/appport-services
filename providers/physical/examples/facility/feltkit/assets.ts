/** What the facility is made of: registering it, saying what each thing is known by, and changing that over its life. */
import { newTagToken, parseIdentifier } from "@appport/physical/identity";
import { fail, s } from "@feltdb/feltkit";
import { app, assets, changes, identities, observations, vendors } from "./app.js";
import { aboutOf, assetOn, changed, mustAsset, now, observedOf } from "./_shared.js";

const INSIDE: Record<string, readonly string[]> = { facility: [], room: ["facility", "room"], equipment: ["facility", "room"], component: ["equipment", "component"], object: ["facility", "room", "equipment"] };

async function checkPlace(db: any, kind: string, place: string | undefined, self?: string) {
  if (place === undefined) return;
  const parent = await mustAsset(db, place);
  if (!INSIDE[kind]!.includes(parent.kind)) fail("INVALID_ARGUMENT", `A ${kind} is not in a ${parent.kind}.`);
  for (let at: string | undefined = place; at; at = (await db.get(assets, at))?.in) if (at === self) fail("INVALID_ARGUMENT", "A thing is not inside itself.");
}

export const register = app.mutation({
  access: "assets.write",
  args: { name: s.string({ minLength: 1 }), kind: s.enum(["facility", "room", "equipment", "component", "object"]), in: s.optional(s.string()), lifecycle: s.optional(s.enum(["planned", "in_service"])), owner: s.optional(s.string()), servicedBy: s.optional(s.string()), note: s.optional(s.string()) },
  returns: s.string(),
  handler: async (ctx, asset) => {
    await checkPlace(ctx.db, asset.kind, asset.in);
    if (asset.servicedBy && !(await ctx.db.get(vendors, asset.servicedBy))) fail("INVALID_ARGUMENT", "No such service provider.");
    const id = await ctx.db.insert(assets, { ...asset, lifecycle: asset.lifecycle ?? "in_service" });
    await changed(ctx.db, ctx.auth.requirePrincipal().id, id, "registered", null, asset.name);
    return id;
  },
});

/** Moves it, hands it over, takes it out of service or retires it. What was, stays in `changes`. */
export const change = app.mutation({
  access: "assets.write",
  args: { asset: s.string(), in: s.optional(s.string()), owner: s.optional(s.string()), servicedBy: s.optional(s.string()), lifecycle: s.optional(s.enum(["planned", "in_service", "out_of_service", "retired"])) },
  returns: s.null(),
  handler: async (ctx, { asset, ...to }) => {
    const by = ctx.auth.requirePrincipal().id;
    const was = await mustAsset(ctx.db, asset);
    if (was.lifecycle === "retired") fail("FAILED_PRECONDITION", "It is retired: its record is kept as it was.");
    await checkPlace(ctx.db, was.kind, to.in, asset);
    if (to.servicedBy && !(await ctx.db.get(vendors, to.servicedBy))) fail("INVALID_ARGUMENT", "No such service provider.");
    const different = Object.entries(to).filter(([k, v]) => v !== undefined && was[k as keyof typeof was] !== v) as Array<[string, string]>;
    if (!different.length) return null;
    await ctx.db.patch(assets, asset, Object.fromEntries(different));
    for (const [what, value] of different) await changed(ctx.db, by, asset, what, was[what as "in"], value);
    // A retired asset is nothing in the plant any more: whatever takes its place can have its connection and its label.
    if (to.lifecycle === "retired") for (const i of await ctx.db.find(identities, { asset })) if (i.current) await end(ctx.db, by, i);
    return null;
  },
});

async function end(db: any, by: string, identity: { id: string; asset: string; kind: string; key: string }) {
  await db.patch(identities, identity.id, { current: undefined, until: now(), endedBy: by });
  await changed(db, by, identity.asset, identity.kind, identity.key, null);
}
async function begin(db: any, by: string, asset: string, kind: "label" | "serial" | "resource", key: string) {
  const found = await mustAsset(db, asset);
  if (found.lifecycle === "retired") fail("FAILED_PRECONDITION", "It is retired.");
  const on = await assetOn(db, key);
  if (on === asset) return;
  if (on) fail("CONFLICT", "That is on another asset. Take it off there first.");
  await db.insert(identities, { asset, kind, key, current: key, since: now(), by });
  await changed(db, by, asset, kind, null, key);
}

/** The random bytes in a token of `ctx.crypto`, which is what both hosts have. */
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function bytes(token: string): number[] {
  const out: number[] = [];
  for (let i = 0, held = 0, bits = 0; i < token.length; i++) {
    held = ((held << 6) | B64.indexOf(token[i]!)) & 0xffff; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((held >> bits) & 0xff); }
  }
  return out;
}

/** A new label to print for an asset. The token says nothing about it, and opens nothing. */
export const printLabel = app.mutation({
  access: "assets.write",
  args: { asset: s.string() }, returns: s.string(),
  handler: async (ctx, { asset }) => {
    const random = bytes(await ctx.crypto.token(64));
    const token = newTagToken((n) => random.splice(0, n) as unknown as Uint8Array);
    await begin(ctx.db, ctx.auth.requirePrincipal().id, asset, "label", `tag:${token}`);
    return token;
  },
});

/** Puts something already on the object (an NFC tag, a manufacturer's code) to use as its label. */
export const attachTag = app.mutation({
  access: "assets.write",
  args: { asset: s.string(), scanned: s.string() }, returns: s.string(),
  handler: async (ctx, { asset, scanned }) => {
    const found = parseIdentifier(scanned) ?? fail("INVALID_ARGUMENT", "That is not a label, an NFC serial number or a GS1 code.");
    await begin(ctx.db, ctx.auth.requirePrincipal().id, asset, "label", found.key);
    return found.key;
  },
});

/**
 * Says which connected resource an asset is, from now on. A replaced controller is the same pump: its connection ends and
 * another begins, and both stay on record with their dates. It gives nobody permission to use the resource.
 */
export const connect = app.mutation({
  access: "assets.write",
  args: { asset: s.string(), resource: s.nullable(s.string()) }, returns: s.null(),
  handler: async (ctx, { asset, resource }) => {
    const by = ctx.auth.requirePrincipal().id;
    await mustAsset(ctx.db, asset);
    if (resource && !(await aboutOf(ctx.db, resource))) fail("NOT_FOUND", "The plant has told this application of no such resource.");
    const key = resource && `resource:${resource}`;
    for (const i of await ctx.db.find(identities, { asset })) if (i.kind === "resource" && i.current && i.current !== key) await end(ctx.db, by, i);
    if (!resource || !key || (await assetOn(ctx.db, key)) === asset) return null;
    await begin(ctx.db, by, asset, "resource", key);
    // What it reads now is this asset's from here on. What it reported before was of whatever it was then.
    const known = await observedOf(ctx.db, resource);
    for (const id of new Set([...Object.values(known?.readings ?? {}).map((r) => r.observation), known?.availabilityFrom])) {
      if (id && !(await ctx.db.get(observations, id))?.asset) await ctx.db.patch(observations, id, { asset });
    }
    return null;
  },
});

export const addVendor = app.mutation({
  access: "assets.write",
  args: { name: s.string({ minLength: 1 }), contact: s.optional(s.string()) }, returns: s.string(),
  handler: (ctx, vendor) => ctx.db.insert(vendors, vendor),
});

/**
 * What a scan leads to: the asset, and nothing more. Reading a label authorizes nothing; whether the reader may see its
 * state or have it moved is decided when they ask for that (facility.ts, operations.ts).
 */
export const scan = app.query({
  access: "assets.read",
  capability: { name: "assets.scan", description: "The asset a scanned QR code or NFC tag is on." },
  args: { scanned: s.string() },
  returns: s.nullable(s.object({ asset: s.doc(assets), place: s.nullable(s.string()) })),
  handler: async (ctx, { scanned }) => {
    const key = parseIdentifier(scanned)?.key;
    const id = key && (await assetOn(ctx.db, key));
    const asset = id && (await ctx.db.get(assets, id));
    if (!asset) return null;
    return { asset, place: (asset.in && (await ctx.db.get(assets, asset.in))?.name) || null };
  },
});

/** Everything an asset has been: where, whose, connected as what. */
export const life = app.query({
  access: "facility.read",
  args: { asset: s.string() },
  handler: async (ctx, { asset }) => ({
    identities: await ctx.db.find(identities, { asset }, { orderBy: [{ field: "since", direction: "desc" }] }),
    changes: await ctx.db.find(changes, { asset }, { orderBy: [{ field: "at", direction: "desc" }] }),
  }),
});
