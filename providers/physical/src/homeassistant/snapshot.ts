/**
 * From what Home Assistant says (registries, actions, states, translations) to physical configuration that an operator
 * reviews and commits. Pure: the same input gives the same bytes, so `git diff` is the review. Reading it from a running
 * Home Assistant is `read.ts`.
 *
 * Only entities carrying the operator's label are considered. Labelling is open only to Home Assistant's administrators,
 * and readable by the provider's non-admin user, so the decision of what may be reached stays with the house's owner,
 * and the committed configuration remains the grant (configuration is the grant; discovery proposes).
 *
 * What it never does: decide that an agent may act (`agents` is never set, so an actuation is closed to agents until the
 * operator says otherwise), declare an attribute that carries a credential, or guess a field's schema.
 */
import { isValidName } from "@appport/protocol";
import { compile, type CapabilityConfiguration, type PhysicalConfiguration, type ResourceConfiguration } from "../config.js";
import { PHYSICAL_CREDENTIALS, physical } from "../provider.js";
import { selectorSchema, type JsonSchema } from "./selectors.js";

// ── What Home Assistant says (the parts used) ───────────────────────────────────────────────────────────────────────

export interface HaRegistryEntity { id: string; entity_id: string; labels?: string[]; area_id?: string | null; device_id?: string | null; disabled_by?: string | null }
export interface HaDevice { id: string; area_id?: string | null; manufacturer?: string | null; model?: string | null }
export interface HaArea { area_id: string; name: string; floor_id?: string | null }
export interface HaFloor { floor_id: string; name: string }
export interface HaLabel { label_id: string; name: string }
export interface HaState { entity_id: string; state: string; attributes: Record<string, unknown> }
export interface HaField { required?: boolean; advanced?: boolean; selector?: unknown; filter?: { supported_features?: number[]; attribute?: Record<string, unknown[]> }; name?: string; description?: string; fields?: Record<string, HaField> }
export interface HaService { name?: string; description?: string; target?: { entity?: HaTargetFilter | HaTargetFilter[] }; fields?: Record<string, HaField> }
interface HaTargetFilter { domain?: string | string[]; supported_features?: number[]; device_class?: string | string[] }

export interface HomeAssistantData {
  readonly haVersion: string;
  readonly labels: readonly HaLabel[];
  readonly entities: readonly HaRegistryEntity[];
  readonly devices: readonly HaDevice[];
  readonly areas: readonly HaArea[];
  readonly floors: readonly HaFloor[];
  readonly services: Readonly<Record<string, Readonly<Record<string, HaService>>>>;
  readonly states: readonly HaState[];
  /** `frontend/get_translations` category `services`: `component.<domain>.services.<service>.name` and the like. */
  readonly translations: Readonly<Record<string, string>>;
}

export interface SnapshotOptions {
  /** Home Assistant's base URL, as the connection will use it. */
  readonly url: string;
  /** The label's name or id. */
  readonly label: string;
  /** The connection's name in the configuration, e.g. `home`. */
  readonly connection: string;
  readonly credential: (typeof PHYSICAL_CREDENTIALS)[number];
  readonly allowInsecure?: boolean;
  /** The configuration committed before: for the report, and to keep the operator's own decisions. */
  readonly previous?: PhysicalConfiguration;
}

export interface SnapshotReport {
  readonly haVersion: string;
  readonly label: string;
  readonly resources: number;
  readonly added: string[];
  readonly removed: string[];
  readonly renamed: Array<{ from: string; to: string }>;
  readonly changed: string[];
  /** Labelled entities, or their capabilities and fields, left out, and why. */
  readonly skipped: Array<{ entity: string; reason: string }>;
  /** Entities without a registry entry: they cannot carry a label, so they cannot be selected. */
  readonly withoutRegistry: number;
  /** Capabilities whose derived typed name (`@appport/physical/typed`) would be refused: the host's `select` must name them. */
  readonly typedNames: Array<{ resource: string; capability: string; name: string; problem: string }>;
}

// ── The domains supported, and what each may do ─────────────────────────────────────────────────────────────────────

type Property = NonNullable<ResourceConfiguration["properties"]>[string];
interface Domain {
  readonly type: (s: HaState) => string;
  readonly properties: (s: HaState) => Record<string, Property>;
  /** Action → the fields a caller may give, by every name Home Assistant has used for them. */
  readonly actions: Readonly<Record<string, readonly string[]>>;
  readonly reportEverySeconds: number;
}

const ON_OFF = { type: "string", enum: ["on", "off"] };
const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });
const features = (s: HaState) => (typeof s.attributes.supported_features === "number" ? s.attributes.supported_features : 0);
const supports = (s: HaState, mask: number) => (features(s) & mask) === mask;
const colorModes = (s: HaState) => (Array.isArray(s.attributes.supported_color_modes) ? (s.attributes.supported_color_modes as string[]) : []);
/** `type` takes lowercase letters, digits and dashes in dotted parts. */
const part = (value: unknown) => (typeof value === "string" && /^[a-z][a-z0-9_]*$/.test(value) ? value.replaceAll("_", "-") : undefined);
const classed = (base: string, s: HaState) => { const c = part(s.attributes.device_class); return c ? `${base}.${c}` : base; };
const unitOf = (s: HaState) => (typeof s.attributes.unit_of_measurement === "string" && s.attributes.unit_of_measurement.length <= 40 ? { unit: s.attributes.unit_of_measurement } : {});

const COVER_POSITION = 4;
const FAN_SET_SPEED = 1;

const DOMAINS: Readonly<Record<string, Domain>> = {
  light: {
    type: () => "device.light",
    properties: (s) => ({
      state: { schema: ON_OFF },
      ...(colorModes(s).some((m) => m !== "onoff") ? { brightness: { schema: nullable({ type: "integer", minimum: 0, maximum: 255 }), path: "attributes.brightness" } } : {}),
      ...(colorModes(s).includes("color_temp") ? { colorTempKelvin: { schema: nullable({ type: "integer" }), unit: "K", path: "attributes.color_temp_kelvin" } } : {})
    }),
    // 2025.1 calls colour temperature `kelvin`; 2026.12 calls it `color_temp_kelvin`.
    actions: { turn_on: ["brightness_pct", "color_temp_kelvin", "kelvin", "rgb_color", "transition"], turn_off: ["transition"] },
    reportEverySeconds: 1
  },
  switch: { type: (s) => classed("device.switch", s), properties: () => ({ state: { schema: ON_OFF } }), actions: { turn_on: [], turn_off: [] }, reportEverySeconds: 1 },
  fan: {
    type: () => "device.fan",
    properties: (s) => ({ state: { schema: ON_OFF }, ...(supports(s, FAN_SET_SPEED) ? { percentage: { schema: nullable({ type: "integer", minimum: 0, maximum: 100 }), unit: "%", path: "attributes.percentage" } } : {}) }),
    actions: { turn_on: [], turn_off: [], set_percentage: ["percentage"] },
    reportEverySeconds: 1
  },
  cover: {
    type: (s) => classed("device.cover", s),
    properties: (s) => ({
      state: { schema: { type: "string", enum: ["open", "opening", "closed", "closing"] } },
      ...(supports(s, COVER_POSITION) ? { position: { schema: nullable({ type: "integer", minimum: 0, maximum: 100 }), unit: "%", path: "attributes.current_position" } } : {})
    }),
    actions: { open_cover: [], close_cover: [], stop_cover: [], set_cover_position: ["position"] },
    reportEverySeconds: 1
  },
  sensor: {
    type: (s) => `sensor.${part(s.attributes.device_class) ?? "generic"}`,
    properties: (s): Record<string, Property> => {
      const a = s.attributes;
      if (a.device_class === "enum" && Array.isArray(a.options)) return { state: { schema: { type: "string", enum: a.options.filter((x) => typeof x === "string") } } };
      // A number arrives as a string, and the adapter reads it as `value`.
      const numeric = a.state_class !== undefined || a.unit_of_measurement !== undefined || /^-?\d+(\.\d+)?$/.test(s.state);
      return numeric ? { value: { schema: { type: "number" }, ...unitOf(s) } } : { state: { schema: { type: "string" } } };
    },
    actions: {},
    reportEverySeconds: 30
  },
  binary_sensor: { type: (s) => classed("sensor.binary", s), properties: () => ({ state: { schema: ON_OFF } }), actions: {}, reportEverySeconds: 1 }
};

/** Labelled domains that are refused, and why, so the report says more than "not supported". */
const EXCLUDED: Readonly<Record<string, string>> = {
  lock: "locks are excluded: opening a door is not for this cut",
  alarm_control_panel: "alarm panels are excluded: disarming is not for this cut",
  siren: "sirens are excluded", valve: "valves are excluded: water and gas", water_heater: "water heaters are excluded", climate: "climate is excluded until it has bounds",
  camera: "cameras are excluded: images and streams are not resource state", media_player: "media players are excluded",
  script: "scripts are excluded: what one does cannot be told from its description", automation: "automations are excluded", scene: "scenes are excluded", button: "buttons are excluded: what one does cannot be told"
};

/** Attributes Home Assistant fills with credentials (a camera's rotating proxy token). Never declared. */
const SECRET_ATTRIBUTES = ["attributes.access_token", "attributes.entity_picture"];

// ── Actions ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const containsAny = (masks: readonly number[] | undefined, s: HaState) => !masks?.length || masks.some((mask) => supports(s, mask));
const list = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

function targets(service: HaService, domain: string, s: HaState): boolean {
  const filters = list(service.target?.entity);
  if (!filters.length) return true;
  return filters.some((f) => (!f.domain || list(f.domain).includes(domain)) && containsAny(f.supported_features, s) && (!f.device_class || list(f.device_class).includes(String(s.attributes.device_class))));
}

function passes(field: HaField, s: HaState): boolean {
  if (!containsAny(field.filter?.supported_features, s)) return false;
  for (const [attribute, values] of Object.entries(field.filter?.attribute ?? {})) {
    const has = s.attributes[attribute];
    if (!(Array.isArray(has) ? has.some((v) => values.includes(v)) : values.includes(has))) return false;
  }
  return true;
}

/** Sections group fields under a name of their own; a field is a field wherever it is. */
function flatten(fields: Record<string, HaField> | undefined): Array<[string, HaField]> {
  return Object.entries(fields ?? {}).flatMap(([name, f]) => (f.fields ? flatten(f.fields) : [[name, f] as [string, HaField]]));
}

function capability(data: HomeAssistantData, domain: string, action: string, allowed: readonly string[], s: HaState, skipped: SnapshotReport["skipped"]): CapabilityConfiguration | null {
  const service = data.services[domain]?.[action];
  const where = `${domain}.${action}`;
  if (!service) { skipped.push({ entity: s.entity_id, reason: `${where}: Home Assistant ${data.haVersion} has no such action` }); return null; }
  if (!targets(service, domain, s)) return null;
  const tr = (key: string) => data.translations[`component.${domain}.services.${action}.${key}`];
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [name, field] of flatten(service.fields)) {
    const permitted = allowed.includes(name);
    if (!permitted) {
      if (field.required) { skipped.push({ entity: s.entity_id, reason: `${where}: requires ${name}, which is not offered` }); return null; }
      continue;
    }
    if (!passes(field, s) || (field.advanced && !field.required)) continue;
    const translated = selectorSchema(field.selector, s.attributes);
    if ("skip" in translated) {
      skipped.push({ entity: s.entity_id, reason: `${where} ${name}: ${translated.skip}` });
      if (field.required) return null;
      continue;
    }
    const title = tr(`fields.${name}.name`) ?? field.name;
    const description = tr(`fields.${name}.description`) ?? field.description;
    properties[name] = { ...translated.schema, ...(title ? { title } : {}), ...(description ? { description } : {}) };
    if (field.required) required.push(name);
  }
  const name = tr("name") ?? service.name;
  const description = tr("description") ?? service.description;
  return {
    description: name && description ? `${name}: ${description}` : name ?? description ?? `Home Assistant's ${where}`,
    effect: "actuation", format: "input", target: where, timeoutSeconds: 10,
    input: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false }
  };
}

// ── The configuration ───────────────────────────────────────────────────────────────────────────────────────────────

/** What the operator decided in the committed configuration, kept across snapshots. */
const KEPT_RESOURCE = ["tenant", "reportEverySeconds", "staleAfterSeconds", "description", "identifiers"] as const;
const KEPT_CAPABILITY = ["agents", "requires", "timeoutSeconds"] as const;

const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

export function buildSnapshot(data: HomeAssistantData, options: SnapshotOptions): { config: PhysicalConfiguration; report: SnapshotReport } {
  const label = data.labels.find((l) => l.label_id === options.label || l.name.toLowerCase() === options.label.toLowerCase());
  if (!label) throw new Error(`Home Assistant has no label "${options.label}". It has: ${data.labels.map((l) => `${l.name} (${l.label_id})`).join(", ") || "none"}`);
  const states = new Map(data.states.map((s) => [s.entity_id, s]));
  const devices = new Map(data.devices.map((d) => [d.id, d]));
  const areas = new Map(data.areas.map((a) => [a.area_id, a]));
  const floors = new Map(data.floors.map((f) => [f.floor_id, f]));
  const registered = new Set(data.entities.map((e) => e.entity_id));
  const skipped: SnapshotReport["skipped"] = [];

  const previous = (options.previous?.resources ?? []).filter((r) => r.connection === options.connection || /^(area|floor)\./.test(r.id));
  const previousByRegistry = new Map(previous.filter((r) => r.labels?.["ha.registry"]).map((r) => [r.labels!["ha.registry"]!, r]));

  const resources: ResourceConfiguration[] = [];
  const usedAreas = new Set<string>();
  for (const entry of [...data.entities].filter((e) => e.labels?.includes(label.label_id)).sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1))) {
    const id = entry.entity_id;
    const domain = id.split(".")[0]!;
    if (entry.disabled_by) { skipped.push({ entity: id, reason: `disabled (by ${entry.disabled_by})` }); continue; }
    const rule = DOMAINS[domain];
    if (!rule) { skipped.push({ entity: id, reason: EXCLUDED[domain] ?? `the ${domain} domain is not supported` }); continue; }
    const s = states.get(id);
    if (!s) { skipped.push({ entity: id, reason: "Home Assistant reports no state for it" }); continue; }
    const device = entry.device_id ? devices.get(entry.device_id) : undefined;
    const areaId = entry.area_id ?? device?.area_id ?? undefined;
    if (areaId && areas.has(areaId)) usedAreas.add(areaId);
    const properties = rule.properties(s);
    for (const p of Object.values(properties)) if (p.path && SECRET_ATTRIBUTES.includes(p.path)) throw new Error(`${id}: ${p.path} carries a credential and is never declared`);
    const capabilities: Record<string, CapabilityConfiguration> = {};
    for (const [action, allowed] of Object.entries(rule.actions)) {
      const made = capability(data, domain, action, allowed, s, skipped);
      if (made) capabilities[action] = made;
    }
    const before = previousByRegistry.get(entry.id);
    const kept = Object.fromEntries(KEPT_RESOURCE.filter((k) => before?.[k] !== undefined).map((k) => [k, before![k]]));
    for (const [name, k] of Object.entries(capabilities)) {
      const was = before?.capabilities?.[name];
      if (was) for (const key of KEPT_CAPABILITY) if (was[key] !== undefined) (k as Record<string, unknown>)[key] = was[key];
    }
    const labels: Record<string, string> = { "ha.registry": entry.id };
    if (device?.manufacturer) labels.manufacturer = device.manufacturer;
    if (device?.model) labels.model = device.model;
    resources.push({
      id, type: rule.type(s), name: typeof s.attributes.friendly_name === "string" && s.attributes.friendly_name ? s.attributes.friendly_name.slice(0, 200) : id,
      ...(areaId && areas.has(areaId) ? { location: `area.${areaId}` } : {}),
      labels, connection: options.connection, state: id, timePath: "lu", reportEverySeconds: rule.reportEverySeconds,
      properties, ...(Object.keys(capabilities).length ? { capabilities } : {}),
      ...kept
    } as ResourceConfiguration);
  }

  const spaces: ResourceConfiguration[] = [];
  const usedFloors = new Set<string>();
  for (const areaId of usedAreas) {
    const area = areas.get(areaId)!;
    const floor = area.floor_id && floors.has(area.floor_id) ? area.floor_id : undefined;
    if (floor) usedFloors.add(floor);
    spaces.push({ id: `area.${areaId}`, type: "space.area", name: area.name, ...(floor ? { location: `floor.${floor}` } : {}) });
  }
  for (const floorId of usedFloors) spaces.push({ id: `floor.${floorId}`, type: "space.floor", name: floors.get(floorId)!.name });

  const all = [...spaces, ...resources].sort((a, b) => (a.id < b.id ? -1 : 1));
  const config = {
    connections: { [options.connection]: { protocol: "homeassistant", url: options.url, credential: options.credential, ...(options.allowInsecure ? { allowInsecure: true } : {}) } },
    resources: all
  } as PhysicalConfiguration;
  const checked = physical.configuration!.validate(config);
  if (!checked.ok) throw new Error(`the snapshot is not valid configuration, which is a bug: ${JSON.stringify(checked.issues).slice(0, 500)}`);
  compile(config);

  // ── The report ──
  const now = new Map(all.map((r) => [r.id, r]));
  const was = new Map(previous.map((r) => [r.id, r]));
  const renamed: SnapshotReport["renamed"] = [];
  for (const r of resources) {
    const before = previousByRegistry.get(r.labels!["ha.registry"]!);
    if (before && before.id !== r.id) renamed.push({ from: before.id, to: r.id });
  }
  const renamedFrom = new Set(renamed.map((x) => x.from));
  const renamedTo = new Set(renamed.map((x) => x.to));
  const typedNames: SnapshotReport["typedNames"] = [];
  const names = new Map<string, string>();
  for (const r of resources) for (const capabilityName of Object.keys(r.capabilities ?? {})) {
    const name = `physical.${r.id}.${capabilityName}`.toLowerCase().replace(/[^a-z0-9.]/g, "");
    const where = `${r.id} ${capabilityName}`;
    if (!isValidName(name)) typedNames.push({ resource: r.id, capability: capabilityName, name, problem: "not an AppPort name: each part must begin with a letter" });
    else if (names.has(name)) typedNames.push({ resource: r.id, capability: capabilityName, name, problem: `the same name as ${names.get(name)}` });
    else names.set(name, where);
  }
  const report: SnapshotReport = {
    haVersion: data.haVersion, label: `${label.name} (${label.label_id})`, resources: resources.length,
    added: options.previous ? [...now.keys()].filter((id) => !was.has(id) && !renamedTo.has(id)) : [],
    removed: options.previous ? [...was.keys()].filter((id) => !now.has(id) && !renamedFrom.has(id)) : [],
    renamed,
    changed: options.previous ? [...now].filter(([id, r]) => was.has(id) && canonical(was.get(id)) !== canonical(r)).map(([id]) => id) : [],
    skipped,
    withoutRegistry: data.states.filter((s) => !registered.has(s.entity_id)).length,
    typedNames
  };
  return { config, report };
}

/** Whether a report says anything differs from the configuration it was compared with. */
export const differs = (report: SnapshotReport) => report.added.length + report.removed.length + report.renamed.length + report.changed.length > 0;
