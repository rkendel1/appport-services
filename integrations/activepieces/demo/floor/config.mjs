/**
 * What the operator of the floor registers: one controller, the operations and events that get names of their own, and
 * who may use them. This is the only file that knows a topic. Activepieces learns all of it from the manifest.
 *
 * One microcontroller is one resource, because it is what is online or not: its beam sensors, label reader, gate, light
 * and display share its power and its connection.
 */
const none = { type: "object", properties: {}, additionalProperties: false };
const LANE = { type: "string", enum: ["ship", "inspect"], description: "ship: to the carrier. inspect: to the inspection bench" };
const PACKAGE = { type: "string", minLength: 1, maxLength: 40, description: "The code on the package's label" };
const on = (id, what) => `floor/${id}/${what}`;

const station = (id, name) => ({
  id, name, type: "fulfillment.station", location: "floor", connection: "floor",
  state: on(id, "state"), timePath: "ts", staleAfterSeconds: 15,
  availability: { source: on(id, "status"), online: "online", offline: "offline" },
  properties: {
    hardware: { schema: { type: "string", enum: ["esp32", "simulator"] } },
    packageOnPad: { schema: { type: "boolean" }, path: "intake.present" },
    packageCode: { schema: { type: "string" }, path: "intake.code" },
    gate: { schema: { type: "string", enum: ["home", "ship", "inspect"] } },
    manualOverride: { schema: { type: "boolean" }, path: "override" },
    light: { schema: { type: "string" } },
    line1: { schema: { type: "string" }, path: "display.line1" },
    line2: { schema: { type: "string" }, path: "display.line2" },
  },
  events: {
    "package.arrived": {
      description: "The intake beam was broken and a label was read", source: on(id, "arrived"), idPath: "eventId", atPath: "ts",
      data: { type: "object", properties: { eventId: { type: "string" }, ts: { type: "string" }, package: { type: "string", description: "The code on its label, or an empty text when none could be read" } }, required: ["eventId", "package"] },
    },
    "package.confirmed": {
      description: "The beam at the end of a lane was broken: a package reached it", source: on(id, "confirmed"), idPath: "eventId", atPath: "ts",
      data: { type: "object", properties: { eventId: { type: "string" }, ts: { type: "string" }, package: { type: "string" }, lane: LANE }, required: ["eventId", "package", "lane"] },
    },
    "override.changed": {
      description: "Someone turned the manual override switch", source: on(id, "override"), idPath: "eventId", atPath: "ts",
      data: { type: "object", properties: { eventId: { type: "string" }, ts: { type: "string" }, active: { type: "boolean" } }, required: ["eventId", "active"] },
    },
  },
  replies: on(id, "replies"),
  capabilities: {
    look: {
      description: "Looks at the intake pad now: whether a package is on it, and the code on its label", effect: "read", target: on(id, "commands"), timeoutSeconds: 3, input: none,
      output: { type: "object", properties: { present: { type: "boolean" }, code: { type: "string" } }, required: ["present", "code"], additionalProperties: false },
    },
    route: {
      description: "Opens the gate toward a lane for the package on the intake pad, and closes it again by itself. The station refuses when another package is on the pad or the manual override is on",
      effect: "actuation", requires: ["gate.operate"], target: on(id, "commands"), timeoutSeconds: 5,
      input: {
        type: "object", required: ["package", "lane"], additionalProperties: false,
        properties: { package: PACKAGE, lane: LANE, openSeconds: { type: "integer", minimum: 1, maximum: 10, default: 4, description: "How long the gate stays open" } },
      },
      output: { type: "object", properties: { lane: LANE, openSeconds: { type: "integer" } }, required: ["lane", "openSeconds"], additionalProperties: false },
    },
    signal: {
      description: "Sets the station's light", effect: "advisory", target: on(id, "commands"), timeoutSeconds: 3,
      input: { type: "object", properties: { state: { type: "string", enum: ["ready", "working", "hold", "fault"], description: "ready: green. working: blue. hold: amber, a person is needed. fault: red" } }, required: ["state"], additionalProperties: false },
    },
    show: {
      description: "Shows two lines on the station's display", effect: "advisory", target: on(id, "commands"), timeoutSeconds: 3,
      input: { type: "object", properties: { line1: { type: "string", maxLength: 16 }, line2: { type: "string", maxLength: 16 } }, required: ["line1", "line2"], additionalProperties: false },
    },
  },
});

export const floor = (url) => ({
  connections: { floor: { protocol: "mqtt", url, credential: "connection-1", clientId: "fulfillment-floor" } },
  resources: [{ id: "floor", type: "space.floor", name: "Fulfillment floor" }, station("station-1", "Station 1")],
});

/** Names a person can read in a dropdown. Without one, `@appport/physical/typed` derives a name from the ids. */
const NAMES = { look: "intake.look", route: "gate.route", signal: "light.signal", show: "display.show", "package.arrived": "package.arrived", "package.confirmed": "package.confirmed", "override.changed": "override.changed" };
export const select = ({ resource, capability, event }) => `${resource.replace("-", "")}.${NAMES[capability ?? event]}`;

/**
 * Who may use the floor. `gate.operate` is what moves the gate, and the assistant does not hold it: an AI client may
 * look, light the lamp and write on the display, and it asks the workflow for anything that moves a package.
 */
const LOOK = ["physical.read", "physical.query"];
export const clients = {
  workflow: { permissions: [...LOOK, "physical.advise", "physical.actuate", "gate.operate"] },
  assistant: { agent: true, permissions: [...LOOK, "physical.advise"] },
  board: { permissions: [...LOOK, "floor.audit"] },
};
