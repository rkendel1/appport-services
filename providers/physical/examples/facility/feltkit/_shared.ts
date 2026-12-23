/** What the modules here share. Nothing in it is callable from outside. */
import { fail, setting } from "@feltdb/feltkit";
import { assets, changes, feeds, identities, observed, resources } from "./app.js";

export const now = () => new Date().toISOString();
export const FEED = "plant";
const seconds = (name: string | undefined, otherwise: number) => (name && Number(name) > 0 ? Number(name) : otherwise);
/** How long after sending a device has to be seen doing what it was asked. */
export const verifySeconds = () => seconds(setting("FACILITY_VERIFY_SECONDS"), 30);
/** How old a reading may be and still be called current. */
export const staleSeconds = () => seconds(setting("FACILITY_STALE_SECONDS"), 60);
/** How long without hearing from the plant before nothing here is called current. */
export const silentSeconds = () => seconds(setting("FACILITY_SILENT_SECONDS"), 45);
export const APPROVAL_MINUTES = 60;

type Db = any;
export type Observed = NonNullable<(typeof observed)["$doc"]>;
export type Feed = NonNullable<(typeof feeds)["$doc"]>;

/** What is on record of a resource, and what that is worth now. */
export interface Knowledge {
  /** `unknown`: the last known values are given, and nothing says they still hold. */
  standing: "current" | "stale" | "unknown";
  why?: string;
  availability: string;
  availabilityAt: string | null;
  readings: Observed["readings"];
  lastObservedAt: string | null;
}

const newest = (o: Observed) => Object.values(o.readings).reduce<string | null>((a, r) => (a && a > r.at ? a : r.at), null);
const ago = (iso: string) => Date.now() - Date.parse(iso);

export function knowledge(o: Observed | null | undefined, feed: Feed | null | undefined): Knowledge {
  if (!o) return { standing: "unknown", why: "Nothing has been observed of it.", availability: "unknown", availabilityAt: null, readings: {}, lastObservedAt: null };
  const known = { availability: o.availability, availabilityAt: o.availabilityAt, readings: o.readings, lastObservedAt: newest(o) };
  // Not hearing from the plant is about this application, not the device: it is said before anything about the device.
  if (!feed || feed.problem || ago(feed.aliveAt) > silentSeconds() * 1000) return { standing: "unknown", why: `This application has not heard from the plant since ${feed?.problemSince ?? feed?.aliveAt ?? "it was set up"}${feed?.problem ? ` (${feed.problem})` : ""}.`, ...known };
  if (o.availability === "disconnected") return { standing: "unknown", why: `It has been disconnected since ${o.availabilityAt}.`, ...known };
  if (o.availability === "unavailable") return { standing: "unknown", why: `The plant's connection to it has been down since ${o.availabilityAt}.`, ...known };
  if (!known.lastObservedAt) return { standing: "unknown", why: "It has reported no reading.", ...known };
  // A value that did not change is not sent again: the plant confirming it counts. An old reading it says is old does not.
  if (o.availability === "degraded" || ago(o.confirmedAt) > staleSeconds() * 1000) return { standing: "stale", why: `Its last reading is from ${known.lastObservedAt}.`, ...known };
  if (o.availability !== "connected") return { standing: "unknown", why: "Whether it is there is not known.", ...known };
  return { standing: "current", ...known };
}

export const feedOf = async (db: Db): Promise<Feed | null> => (await db.find(feeds, { feed: FEED }))[0] ?? null;
export const observedOf = async (db: Db, resource: string): Promise<Observed | null> => (await db.find(observed, { resource }))[0] ?? null;
export const aboutOf = async (db: Db, resource: string) => (await db.find(resources, { resource }))[0] ?? null;

/** The asset a key is on now. */
export async function assetOn(db: Db, key: string): Promise<string | undefined> {
  return (await db.find(identities, { current: key }))[0]?.asset;
}
/** The resource an asset is connected as now. */
export async function resourceOf(db: Db, asset: string): Promise<string | undefined> {
  const found = (await db.find(identities, { asset })).find((i: NonNullable<(typeof identities)["$doc"]>) => i.kind === "resource" && i.current);
  return found?.key.slice("resource:".length);
}
export async function mustAsset(db: Db, id: string): Promise<NonNullable<(typeof assets)["$doc"]>> {
  return (await db.get(assets, id)) ?? fail("NOT_FOUND", "No such asset.");
}
export const changed = (db: Db, by: string, asset: string, what: string, from: string | null | undefined, to: string | null | undefined) =>
  db.insert(changes, { asset, what, from: from ?? null, to: to ?? null, at: now(), by });
export const latestFirst = <T>(rows: T[], at: (row: T) => string) => [...rows].sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
