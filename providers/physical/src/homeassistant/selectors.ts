/**
 * Home Assistant describes an action's fields with selectors (what its UI shows). These turn the ones a capability
 * needs into JSON Schema that the physical configuration enforces (config.ts `ENFORCED`). Anything else is not guessed:
 * the field is left out, and a capability that requires it is left out, with the reason in the report.
 *
 * Seen in both supported releases (test/fixtures/homeassistant): `number` (with no `step` in 2025.1), `boolean`,
 * `select`, `color_temp` (kelvin), `color_rgb` (`null` in 2025.1, `{}` in 2026.12), `text`, `state`, `object`, `constant`.
 */
export type JsonSchema = Record<string, unknown>;
export type Translated = { readonly schema: JsonSchema } | { readonly skip: string };

/** The selector's kind and its settings: `{ number: { min, max } }` is `["number", { min, max }]`. */
export function selectorKind(selector: unknown): [string, Record<string, unknown>] | null {
  if (typeof selector !== "object" || selector === null) return null;
  const entries = Object.entries(selector);
  if (entries.length !== 1) return null;
  const [kind, settings] = entries[0]!;
  return [kind, typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {}];
}

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** A field's schema, or why it has none. `attributes` are the entity's, for bounds it knows better than the action. */
export function selectorSchema(selector: unknown, attributes: Record<string, unknown> = {}): Translated {
  const parsed = selectorKind(selector);
  if (!parsed) return { skip: "it has no selector" };
  const [kind, o] = parsed;
  switch (kind) {
    case "number": {
      const step = finite(o.step) ?? 1;
      if (o.step === "any" || !Number.isInteger(step)) return { schema: { type: "number", ...bounds(o.min, o.max) } };
      return { schema: { type: "integer", ...bounds(o.min, o.max) } };
    }
    case "boolean":
      return { schema: { type: "boolean" } };
    case "select": {
      if (o.multiple === true || o.custom_value === true) return { skip: "a select that takes several or free values is not supported" };
      const values = (Array.isArray(o.options) ? o.options : []).map((x) => (typeof x === "string" ? x : (x as { value?: unknown })?.value)).filter((x): x is string => typeof x === "string");
      if (!values.length) return { skip: "a select without options" };
      return { schema: { type: "string", enum: values } };
    }
    case "color_temp": {
      if (o.unit !== undefined && o.unit !== "kelvin") return { skip: `color temperature in ${String(o.unit)} is not supported` };
      return { schema: { type: "integer", ...bounds(attributes.min_color_temp_kelvin ?? o.min, attributes.max_color_temp_kelvin ?? o.max) } };
    }
    case "color_rgb":
      return { schema: { type: "array", items: { type: "integer", minimum: 0, maximum: 255 }, minItems: 3, maxItems: 3 } };
    default:
      return { skip: `the ${kind} selector is not supported` };
  }
}

function bounds(min: unknown, max: unknown): JsonSchema {
  return { ...(finite(min) !== undefined ? { minimum: finite(min) } : {}), ...(finite(max) !== undefined ? { maximum: finite(max) } : {}) };
}
