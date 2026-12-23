/**
 * A facility: its assets and rooms, their labels, maintenance, and the equipment that is connected.
 *
 * What the application owns (which asset a label is on, what was done to it, who asked the pump for what) is here, in its
 * own FeltDB. What a pump is doing is asked of AppPort. No protocol appears in this directory.
 */
import { feltkit, s } from "@feltdb/feltkit";
import { plant } from "../plant.js";

export const app = feltkit({
  name: "facility",
  roles: {
    visitor: ["assets.read"],
    technician: ["assets.*", "maintenance.*", "equipment.read", "physical.read"],
    // May move things. `pumps.operate` is what the pump's own setSpeed asks for, beside the permission to actuate at all.
    operator: ["assets.read", "maintenance.*", "equipment.*", "physical.read", "physical.query", "physical.actuate", "pumps.operate", "physical.monitor"],
    // An agent holding even the operator's permissions is refused by the pump's capability, which is not open to agents.
    assistant: ["assets.read", "maintenance.request", "equipment.*", "physical.read", "physical.query", "physical.actuate", "pumps.operate"],
    // Another application of ours, which reaches this one's equipment over AppPort (examples/rounds).
    rounds: ["physical.read", "physical.actuate", "pumps.operate"],
    // A gateway that pushes its events: `POST /api/capability/physical.events.submit` with a session of its own.
    gateway: ["physical.submit"],
    ingest: ["ingest.run", "physical.consume"],
  },
  providers: {
    physical: { module: "@appport/physical", config: plant, credentials: { "connection-1": "plant" } },
  },
  components: {
    ingest: { entry: "ingest/component.ts", routes: ["/_ingest"], principal: { id: "component:ingest", roles: ["ingest"] } },
  },
  dev: {
    users: [
      { id: "vera", name: "Vera (visitor)", roles: ["visitor"] },
      { id: "tariq", name: "Tariq (technician)", roles: ["technician"] },
      { id: "olga", name: "Olga (operator)", roles: ["operator"] },
    ],
  },
});

/** Everything a label can be on: a machine, a room, a ladder. `resource` is its id in AppPort when it is connected. */
export const assets = app.collection("assets", {
  name: s.string({ minLength: 1 }),
  kind: s.enum(["equipment", "space", "object"]),
  in: s.optional(s.string()),
  resource: s.optional(s.string()),
  note: s.optional(s.string()),
}, { unique: [{ fields: ["resource"], sparse: true }] });

/** Which asset a label is on. One label, one asset; moving it is a new record of who did so. */
export const tags = app.collection("tags", {
  key: s.string(), asset: s.string(), attachedBy: s.string(), attachedAt: s.string(),
}, { unique: [{ fields: ["key"] }] });

export const maintenance = app.collection("maintenance", {
  asset: s.string(), title: s.string({ minLength: 3 }), status: s.enum(["open", "done"]),
  requestedBy: s.string(), requestedAt: s.string(), doneBy: s.optional(s.string()), doneAt: s.optional(s.string()),
});

/** What happened, as AppPort normalized it, once per event id. */
export const happenings = app.collection("happenings", {
  eventId: s.string(), resource: s.string(), type: s.string(), at: s.string(), data: s.record(s.unknown()), provenance: s.record(s.unknown()),
}, { unique: [{ fields: ["eventId"] }] });

/** What people asked equipment to do, and how it ended. `unknown` stays so until the pump or a person says. One left
 * at `requested` was cut short by a crash: it may have been done, so it is as good as `unknown`. */
export const commands = app.collection("commands", {
  resource: s.string(), capability: s.string(), input: s.record(s.unknown()), requestedBy: s.string(), requestedAt: s.string(),
  invocation: s.string(), status: s.enum(["requested", "accepted", "completed", "failed", "refused", "unknown"]), detail: s.optional(s.string()), endedAt: s.optional(s.string()),
}, { unique: [{ fields: ["invocation"] }] });

/** How far the application has taken events. Written in the transaction that stores them. */
export const positions = app.collection("positions", { feed: s.string(), cursor: s.string() }, { unique: [{ fields: ["feed"] }] });
