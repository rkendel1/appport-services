/**
 * Facility Operations: what a facility is made of, what has been observed of it, what was asked of it, and what is wanted.
 *
 * Everything the application knows is here, in its own FeltDB, and three things are never merged into one status:
 *   observed   what a device was reported to say, when, by which way (`observations`, `observed`)
 *   desired    what this application wants of it, and whether that was seen to come about (`desired`)
 *   ours       what people and agents decided and did (`assets`, `maintenance`, `operations`, `issues`, `interpretations`)
 *
 * It reaches devices only through the capabilities it `requires`; its operator binds those to whoever has them. No
 * protocol, address or credential is in this application, and it runs on FeltKit or as an AppBoundry guest unchanged.
 */
import { feltkit, s } from "@feltdb/feltkit";

export const app = feltkit({
  name: "facility",
  roles: {
    visitor: ["assets.read"],
    // Knows the building and keeps its records. May ask for an operation; someone who may perform it decides.
    technician: ["assets.*", "facility.read", "maintenance.*", "issues.write", "operations.request"],
    // May have equipment moved: at once when they ask themselves, and by approving what others ask.
    operator: ["assets.*", "facility.read", "maintenance.*", "issues.write", "operations.*", "plant.ask", "correspondents.write"],
    // The organization's EVE, through eve/connector.ts. It reads, interprets, and asks. `operations.perform` is not here,
    // so nothing it says can move anything until a person who holds it agrees.
    eve: ["facility.read", "maintenance.request", "interpretations.write", "operations.request", "correspondents.check"],
    // Whoever keeps the observation job running: a service, not a person.
    observer: ["observations.record", "plant.ask", "jobs.create", "jobs.execute"],
  },
  requires: [
    { name: "physical.resources.list", versions: "1", purpose: "Know which connected resources exist and what they offer" },
    { name: "physical.resources.state", versions: "1", purpose: "Reconcile what is recorded with what the plant last heard" },
    { name: "physical.events.read", versions: "1", purpose: "Take what happens, once it is stored here" },
    { name: "physical.actuate", versions: "1", purpose: "Have equipment do what an authorized person asked", optional: true },
  ],
  components: {
    eve: {
      entry: "eve/connector.ts", routes: ["/eve/"], required: false,
      principal: { id: "component:eve", roles: ["eve"], displayName: "Org EVE" },
      credentials: ["org-eve-url", "org-eve-token", "org-eve-grant"],
      description: "Offers this facility to the organization's EVE (eve-capabilities/1).",
    },
  },
  services: { jobs: { handlers: { observe: "observe:run" } } },
  dev: {
    users: [
      { id: "vera", name: "Vera (visitor)", roles: ["visitor"] },
      { id: "tariq", name: "Tariq (technician)", roles: ["technician"] },
      { id: "olga", name: "Olga (operator)", roles: ["operator"] },
      { id: "oscar", name: "Oscar (operator)", roles: ["operator"] },
      { id: "observer", name: "Observation service", roles: ["observer"] },
    ],
  },
});

const by = s.string();
const time = s.string();
const facts = () => s.record(s.unknown());

// ── What there is ────────────────────────────────────────────────────────────────────────────────

/** A facility, a room, a machine, a part of one, or a ladder. Its id is the application's, and outlives every device in it. */
export const assets = app.collection("assets", {
  name: s.string({ minLength: 1, maxLength: 120 }),
  kind: s.enum(["facility", "room", "equipment", "component", "object"]),
  in: s.optional(s.string()),
  lifecycle: s.enum(["planned", "in_service", "out_of_service", "retired"]),
  /** Which part of the organization answers for it. Not a permission. */
  owner: s.optional(s.string()),
  /** The service provider who looks after it. */
  servicedBy: s.optional(s.string()),
  note: s.optional(s.string()),
}, { indexes: [{ fields: ["in"] }] });

/**
 * What an asset is known by elsewhere: a `label` stuck on it, a `serial` the maker gave it, the `resource` it is in the
 * plant's connectivity. Each has a beginning and an end, so replacing a controller or a label keeps the asset's history.
 * `current` is the key while it holds, so one key is on one asset at a time.
 */
export const identities = app.collection("identities", {
  asset: s.string(), kind: s.enum(["label", "serial", "resource"]), key: s.string(), current: s.optional(s.string()),
  since: time, by, until: s.optional(time), endedBy: s.optional(by),
}, { unique: [{ fields: ["current"], sparse: true }], indexes: [{ fields: ["asset"] }, { fields: ["key"] }] });

/** What was changed about an asset and by whom: moved, retired, handed to another owner, a controller replaced. */
export const changes = app.collection("changes", { asset: s.string(), what: s.string(), from: s.nullable(s.string()), to: s.nullable(s.string()), at: time, by }, { indexes: [{ fields: ["asset"] }] });

export const vendors = app.collection("vendors", { name: s.string({ minLength: 1 }), contact: s.optional(s.string()) }, { unique: [{ fields: ["name"] }] });

// ── What was observed ────────────────────────────────────────────────────────────────────────────

/** What the plant says of a connected resource: what it is, reports and offers. Kept so it is known while the plant is not. */
export const resources = app.collection("resources", { resource: s.string(), about: facts(), seenAt: time, gone: s.boolean() }, { unique: [{ fields: ["resource"] }] });

/**
 * One thing that was reported, kept as it was. A reading that says again what was known is not kept twice; it moves the
 * time in `observed` on. `at` is when it was so (`provenance.time` says by whose clock), `receivedAt`
 * when the plant heard it, `recordedAt` when it got here. `late`: something newer was already known, so it changed nothing.
 */
export const observations = app.collection("observations", {
  eventId: s.string(), resource: s.string(), asset: s.optional(s.string()), type: s.string(),
  /** `event`: handed over by the plant. `reconciled`: read from the plant to make up for what was not heard. */
  source: s.enum(["event", "reconciled"]),
  at: time, receivedAt: time, recordedAt: time, late: s.boolean(), data: facts(), provenance: facts(),
}, { unique: [{ fields: ["eventId"] }], indexes: [{ fields: ["resource", "at"] }, { fields: ["asset", "at"] }] });

/** The newest of each reading, and which observation it is from. Never what anyone wants or believes. */
export const observed = app.collection("observed", {
  resource: s.string(),
  availability: s.string(), availabilityAt: s.nullable(time), availabilityFrom: s.nullable(s.string()),
  readings: s.record(s.object({ value: s.unknown(), unit: s.optional(s.string()), at: time, receivedAt: time, observation: s.string() })),
  /** When the plant was last heard to confirm this, changed or not. */
  confirmedAt: time,
}, { unique: [{ fields: ["resource"] }] });

/** How far the plant's events are taken. Written in the transaction that stores them. */
export const feeds = app.collection("feeds", {
  feed: s.string(), run: s.string(),
  /** Who the plant knows this application as, from its receipts. Not a credential. */
  principal: s.optional(s.string()),
  cursor: s.nullable(s.string()), startedBy: by,
  aliveAt: time, reconciledAt: s.nullable(time), dropped: s.integer(),
  problem: s.optional(s.string()), problemSince: s.optional(time),
}, { unique: [{ fields: ["feed"] }] });

// ── What is wanted, and what was done about it ───────────────────────────────────────────────────

/** What this application wants a reading to be, and whether it was seen to be. Replaced by the next thing wanted. */
export const desired = app.collection("desired", {
  key: s.string(), resource: s.string(), property: s.string(), value: s.unknown(), operation: s.string(), setBy: by, setAt: time,
  outcome: s.enum(["waiting", "achieved", "missed", "drifted", "unresolved"]), judgedAt: s.optional(time), judgedFrom: s.optional(s.string()),
}, { unique: [{ fields: ["key"] }], indexes: [{ fields: ["resource"] }] });

export const OPERATION_STATUS = ["pending_approval", "dispatched", "acknowledged", "executed", "verified", "not_achieved", "failed", "refused", "unknown", "rejected", "withdrawn", "expired"] as const;

/**
 * Something asked of equipment, and how it ended. The plant keeps its own record of the call; this is why it was made, who
 * agreed, and what was seen to come of it.
 *
 *   dispatched     sent, or about to be. A crash here leaves it `unknown`, never `failed`
 *   acknowledged   the device took it on
 *   executed       the device says it did it. That is its word
 *   verified       a later observation shows what was asked for
 *   not_achieved   the device said it did, and the observations since say otherwise
 *   refused        not permitted: nothing was sent to the device
 *   failed         nothing was attempted, or the device says it could not
 *   unknown        it may have happened. Nobody repeats it by itself
 */
export const operations = app.collection("operations", {
  /** Set by who asks, so asking twice is asking once. */
  key: s.string(),
  asset: s.string(), resource: s.string(), capability: s.string(), input: facts(), reason: s.string(), evidence: s.array(s.string()),
  requestedBy: by, requestedAt: time,
  /** For whom EVE asked, as Org EVE confirmed it, and its invocation there. */
  onBehalfOf: s.optional(s.string()), via: s.optional(s.string()),
  status: s.enum(OPERATION_STATUS),
  authorizedBy: s.optional(by), authorizedAt: s.optional(time), comment: s.optional(s.string()), expiresAt: s.optional(time),
  dispatchedAt: s.optional(time), verifyBy: s.optional(time),
  expect: s.nullable(facts()),
  /** From the plant: the command's id on the device, and the plant's authority's decision. */
  invocation: s.optional(s.string()), provider: s.optional(facts()), receipt: s.optional(facts()),
  detail: s.optional(s.string()), endedAt: s.optional(time), verifiedFrom: s.optional(s.string()),
}, { unique: [{ fields: ["key"] }, { fields: ["invocation"], sparse: true }], indexes: [{ fields: ["asset"] }, { fields: ["resource", "status"] }, { fields: ["status"] }] });

/** Every step an operation went through. Only added to. */
export const operationSteps = app.collection("operationSteps", { operation: s.string(), n: s.integer(), step: s.string(), at: time, by, detail: s.optional(s.string()), observation: s.optional(s.string()) }, { indexes: [{ fields: ["operation"] }] });

/** Something is wrong. Opened by a rule from an observation, or by a person; `open` keeps one of a kind per asset or resource. */
export const issues = app.collection("issues", {
  asset: s.optional(s.string()), resource: s.optional(s.string()), kind: s.string(), summary: s.string(), evidence: s.array(s.string()),
  openedAt: time, openedBy: by, open: s.optional(s.string()), closedAt: s.optional(time), closedBy: s.optional(by), closing: s.optional(s.string()),
}, { unique: [{ fields: ["open"], sparse: true }], indexes: [{ fields: ["asset"] }] });

export const maintenance = app.collection("maintenance", {
  key: s.optional(s.string()),
  asset: s.string(), title: s.string({ minLength: 3, maxLength: 200 }), detail: s.optional(s.string()), evidence: s.array(s.string()),
  status: s.enum(["open", "done", "cancelled"]), requestedBy: by, onBehalfOf: s.optional(s.string()), requestedAt: time,
  assignedTo: s.optional(s.string()), doneBy: s.optional(by), doneAt: s.optional(time), outcome: s.optional(s.string()),
}, { unique: [{ fields: ["key"], sparse: true }], indexes: [{ fields: ["asset"] }] });

/** What someone, usually EVE, makes of the observations it names. An opinion with its evidence, and shown as one. */
export const interpretations = app.collection("interpretations", {
  key: s.string(), asset: s.string(), kind: s.enum(["anomaly", "explanation", "recommendation", "assessment"]), summary: s.string({ minLength: 3, maxLength: 2000 }),
  evidence: s.array(s.string()), by, onBehalfOf: s.optional(s.string()), via: s.optional(s.string()), at: time,
}, { unique: [{ fields: ["key"] }], indexes: [{ fields: ["asset"] }] });

/** Whom EVE may ask for here (eve.ts). `person` is their id in the organization's EVE. */
export const correspondents = app.collection("correspondents", { person: s.string(), name: s.string(), may: s.array(s.enum(["read", "request"])), by }, { unique: [{ fields: ["person"] }] });
