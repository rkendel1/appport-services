import { ArraySubProps, InputPropertyMap, Property } from '@activepieces/pieces-framework';
import { json } from './json';

function fromSchema(schema: unknown): InputForm {
  const root = resolve({ schema, root: schema });
  if (root === undefined) {
    return { kind: 'fields', fields: [], skeleton: {} };
  }
  if (!isPlainObject(root) || hasSeparator(root)) {
    const required = !acceptsNothing(root);
    const base = { displayName: 'Input', description: describe({ schema: root, note: undefined }), required };
    return { kind: 'whole', field: { key: WHOLE_INPUT_KEY, path: [WHOLE_INPUT_KEY], required, ...control({ schema: root, root: schema, base }) } };
  }
  return {
    kind: 'fields',
    fields: objectFields({ schema: root, root: schema, path: [], titles: [], required: true }),
    skeleton: skeletonOf({ schema: root, root: schema, depth: 0 }),
  };
}

function toProperties(form: InputForm): InputPropertyMap {
  const fields = form.kind === 'whole' ? [form.field] : form.fields;
  return Object.fromEntries(fields.map((field) => [field.key, field.property]));
}

function toInput({ form, values }: { form: InputForm; values: Record<string, unknown> }): unknown {
  return form.kind === 'whole'
    ? convert({ field: form.field, value: values[form.field.key] }) ?? {}
    : collect({ fields: form.fields, values, skeleton: form.skeleton });
}

function collect({ fields, values, skeleton }: { fields: ConvertibleField[]; values: Record<string, unknown>; skeleton: Record<string, unknown> }): Record<string, unknown> {
  return fields.reduce<Record<string, unknown>>((input, field) => {
    const value = convert({ field, value: values[field.key] ?? valueAt({ values, path: field.path }) });
    return value === undefined ? input : withValue({ target: input, path: field.path, value });
  }, skeleton);
}

function objectFields({ schema, root, path, titles, required }: ObjectFieldsParams): FormField[] {
  const requiredNames = json.texts(schema['required']);
  return Object.entries(json.record(schema['properties'])).flatMap(([name, value]) => {
    const property = resolve({ schema: value, root }) ?? {};
    const fieldPath = [...path, name];
    const fieldTitles = [...titles, json.text(property['title']) ?? humanize(name)];
    const isRequired = required && requiredNames.includes(name);
    if (isFlattened({ schema: property, depth: path.length })) {
      return objectFields({ schema: property, root, path: fieldPath, titles: fieldTitles, required: isRequired });
    }
    const note = !isRequired && requiredNames.includes(name) ? `Required when ${titles.join(' → ')} is given.` : undefined;
    const base = { displayName: fieldTitles.join(' → '), description: describe({ schema: property, note }), required: isRequired };
    return [{ key: fieldPath.join(PATH_SEPARATOR), path: fieldPath, required: isRequired, ...control({ schema: property, root, base }) }];
  });
}

function skeletonOf({ schema, root, depth }: { schema: JsonSchema; root: unknown; depth: number }): Record<string, unknown> {
  const properties = json.record(schema['properties']);
  return Object.fromEntries(
    json.texts(schema['required']).flatMap((name) => {
      const property = resolve({ schema: properties[name], root }) ?? {};
      return isFlattened({ schema: property, depth }) ? [[name, skeletonOf({ schema: property, root, depth: depth + 1 })]] : [];
    })
  );
}

function isFlattened({ schema, depth }: { schema: JsonSchema; depth: number }): boolean {
  return depth < MAX_NESTING && isPlainObject(schema) && !hasSeparator(schema) && Object.keys(json.record(schema['properties'])).length > 0;
}

function hasSeparator(schema: JsonSchema): boolean {
  return Object.keys(json.record(schema['properties'])).some((name) => name.includes(PATH_SEPARATOR));
}

function control({ schema, root, base }: ControlParams): Pick<FormField, 'type' | 'property' | 'items'> {
  const choices = choicesOf(schema);
  if (choices !== undefined) {
    return { type: 'as-is', property: Property.StaticDropdown({ ...base, defaultValue: schema['default'] ?? onlyRequired({ choices, base }), options: { options: choices } }) };
  }
  const type = typeOf(schema);
  if (type === 'array') {
    return listControl({ schema, root, base });
  }
  if (type === 'object' || isObjectUnion({ schema, root })) {
    return isMapOfText(schema)
      ? { type: 'object', property: Property.Object({ ...base, defaultValue: json.isRecord(schema['default']) ? schema['default'] : undefined }) }
      : { type: 'object', property: Property.Json({ ...base, description: withSchema({ description: base.description, schema }), defaultValue: json.isRecord(schema['default']) ? schema['default'] : undefined }) };
  }
  return scalarControl({ schema, base, type });
}

function scalarControl({ schema, base, type }: { schema: JsonSchema; base: FieldBase; type: string | undefined }) {
  const fallback = schema['default'];
  switch (type) {
    case 'string':
      if (schema['format'] === 'date-time') {
        return { type: 'as-is' as const, property: Property.DateTime({ ...base, defaultValue: json.text(fallback) }) };
      }
      return {
        type: 'as-is' as const,
        property: (json.integer(schema['maxLength']) ?? 0) > LONG_TEXT_LENGTH
          ? Property.LongText({ ...base, defaultValue: json.text(fallback) })
          : Property.ShortText({ ...base, defaultValue: json.text(fallback) }),
      };
    case 'number':
    case 'integer':
      return { type: 'as-is' as const, property: Property.Number({ ...base, defaultValue: typeof fallback === 'number' ? fallback : undefined }) };
    case 'boolean':
      return base.required || typeof fallback === 'boolean'
        ? { type: 'as-is' as const, property: Property.Checkbox({ ...base, defaultValue: fallback === true }) }
        : { type: 'as-is' as const, property: Property.StaticDropdown({ ...base, options: { options: YES_NO } }) };
    default:
      return { type: 'any' as const, property: Property.LongText({ ...base, description: withSchema({ description: [base.description, ANY_VALUE_NOTE].filter(Boolean).join(' '), schema }) }) };
  }
}

function listControl({ schema, root, base }: ControlParams): Pick<FormField, 'type' | 'property' | 'items'> {
  const items = resolve({ schema: schema['items'], root }) ?? {};
  const choices = choicesOf(items);
  const defaults = Array.isArray(schema['default']) ? schema['default'] : undefined;
  if (choices !== undefined) {
    return { type: 'list', property: Property.StaticMultiSelectDropdown({ ...base, defaultValue: defaults, options: { options: choices } }) };
  }
  const itemType = typeOf(items);
  if (itemType !== undefined && ['string', 'number', 'integer', 'boolean'].includes(itemType)) {
    return { type: 'list', items: { type: itemType, fields: [] }, property: Property.Array({ ...base, defaultValue: defaults }) };
  }
  const columns = isPlainObject(items) ? Object.entries(json.record(items['properties'])) : [];
  const itemRequired = json.texts(items['required']);
  if (columns.length === 0) {
    return { type: 'list', property: Property.Json({ ...base, description: withSchema({ description: base.description, schema }), defaultValue: defaults }) };
  }
  const fields = columns.map(([name, value]) => {
    const column = resolve({ schema: value, root }) ?? {};
    const required = itemRequired.includes(name);
    const columnBase = { displayName: json.text(column['title']) ?? humanize(name), description: describe({ schema: column, note: undefined }), required };
    return { key: name, path: [name], required, ...columnControl({ schema: column, base: columnBase }) };
  });
  const properties: ArraySubProps<boolean> = Object.fromEntries(fields.map((field) => [field.key, field.property]));
  return {
    type: 'list',
    items: { type: 'object', fields },
    property: Property.Array({ ...base, properties }),
  };
}

function columnControl({ schema, base }: { schema: JsonSchema; base: FieldBase }) {
  const choices = choicesOf(schema);
  if (choices !== undefined) {
    return { type: 'as-is' as const, property: Property.StaticDropdown({ ...base, defaultValue: schema['default'] ?? onlyRequired({ choices, base }), options: { options: choices } }) };
  }
  const type = typeOf(schema);
  return type === 'array' || type === 'object'
    ? { type: 'object' as const, property: Property.Json({ ...base, description: withSchema({ description: base.description, schema }) }) }
    : scalarControl({ schema, base, type });
}

function convert({ field, value }: { field: ConvertibleField; value: unknown }): unknown {
  if (value === undefined || value === null || (value === '' && !field.required)) {
    return undefined;
  }
  switch (field.type) {
    case 'any':
      return typeof value === 'string' ? json.parse(value) ?? value : value;
    case 'object': {
      const parsed = typeof value === 'string' ? json.parse(value) ?? value : value;
      return !field.required && json.isRecord(parsed) && Object.keys(parsed).length === 0 ? undefined : parsed;
    }
    case 'list': {
      const parsed = typeof value === 'string' ? json.parse(value) ?? [value] : value;
      const items = Array.isArray(parsed) ? parsed.map((item) => convertItem({ items: field.items, item })) : parsed;
      return !field.required && Array.isArray(items) && items.length === 0 ? undefined : items;
    }
    default:
      return value;
  }
}

function convertItem({ items, item }: { items: FormField['items']; item: unknown }): unknown {
  if (items === undefined) {
    return item;
  }
  if (items.type === 'object') {
    return collect({ fields: items.fields, values: json.record(item), skeleton: {} });
  }
  if (typeof item !== 'string' || items.type === 'string') {
    return item;
  }
  const parsed = json.parse(item);
  return typeof parsed === 'number' || typeof parsed === 'boolean' ? parsed : item;
}

function resolve({ schema, root }: { schema: unknown; root: unknown }): JsonSchema | undefined {
  if (!json.isRecord(schema)) {
    return undefined;
  }
  const reference = json.text(schema['$ref']);
  if (reference !== undefined) {
    const { $ref: _, ...siblings } = schema;
    const target = followReference({ reference, root, seen: [] });
    return target === undefined ? siblings : resolveNullable({ schema: { ...target, ...siblings }, root });
  }
  return resolveNullable({ schema, root });
}

function followReference({ reference, root, seen }: { reference: string; root: unknown; seen: string[] }): JsonSchema | undefined {
  if (!reference.startsWith('#/') || seen.includes(reference)) {
    return undefined;
  }
  const target = reference
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce<unknown>((node, segment) => json.record(node)[segment], root);
  if (!json.isRecord(target)) {
    return undefined;
  }
  const next = json.text(target['$ref']);
  return next === undefined ? target : followReference({ reference: next, root, seen: [...seen, reference] });
}

function resolveNullable({ schema, root }: { schema: JsonSchema; root: unknown }): JsonSchema {
  const combinator = ['anyOf', 'oneOf'].find((name) => Array.isArray(schema[name]));
  if (combinator === undefined) {
    return schema;
  }
  const branches = json.list(schema[combinator]).filter((branch) => json.record(branch)['type'] !== 'null');
  if (branches.length !== 1) {
    return schema;
  }
  const { [combinator]: _, ...siblings } = schema;
  return { ...resolve({ schema: branches[0], root }), ...siblings };
}

function choicesOf(schema: JsonSchema): Choice[] | undefined {
  const branches = json.list(schema['oneOf'] ?? schema['anyOf']);
  if (branches.length > 0 && branches.every((branch) => json.record(branch)['const'] !== undefined)) {
    return branches.map(json.record).map((branch) => ({
      label: json.text(branch['title']) ?? json.text(branch['description']) ?? String(branch['const']),
      value: branch['const'],
    }));
  }
  const values = schema['const'] === undefined ? json.list(schema['enum']) : [schema['const']];
  const scalars = values.filter((value) => ['string', 'number', 'boolean'].includes(typeof value));
  return scalars.length === 0 || scalars.length < values.filter((value) => value !== null).length
    ? undefined
    : scalars.map((value) => ({ label: String(value), value }));
}

function onlyRequired({ choices, base }: { choices: Choice[]; base: FieldBase }): unknown {
  return base.required && choices.length === 1 ? choices[0].value : undefined;
}

function typeOf(schema: JsonSchema): string | undefined {
  const types = (Array.isArray(schema['type']) ? json.texts(schema['type']) : json.texts([schema['type']])).filter((type) => type !== 'null');
  if (types.length === 1) {
    return types[0];
  }
  return types.length === 0 && json.isRecord(schema['properties']) ? 'object' : undefined;
}

function isPlainObject(schema: JsonSchema): boolean {
  const isOpenMap = !json.isRecord(schema['properties']) && schema['additionalProperties'] !== false;
  return typeOf(schema) === 'object' && !isCombined(schema) && !isOpenMap;
}

function isCombined(schema: JsonSchema): boolean {
  return ['allOf', 'anyOf', 'oneOf'].some((name) => Array.isArray(schema[name]));
}

function isMapOfText(schema: JsonSchema): boolean {
  return !json.isRecord(schema['properties']) && json.record(schema['additionalProperties'])['type'] === 'string';
}

function isObjectUnion({ schema, root }: { schema: JsonSchema; root: unknown }): boolean {
  const branches = json.list(schema['oneOf'] ?? schema['anyOf'] ?? schema['allOf']);
  return branches.length > 0 && branches.every((branch) => typeOf(resolve({ schema: branch, root }) ?? {}) === 'object');
}

function acceptsNothing(schema: JsonSchema): boolean {
  return typeOf(schema) === 'object' ? !isCombined(schema) : Object.keys(schema).length === 0 || schema['type'] === 'null';
}

function describe({ schema, note }: { schema: JsonSchema; note: string | undefined }): string {
  const limits = [
    limit({ label: 'minimum', value: schema['minimum'] }),
    limit({ label: 'more than', value: schema['exclusiveMinimum'] }),
    limit({ label: 'maximum', value: schema['maximum'] }),
    limit({ label: 'less than', value: schema['exclusiveMaximum'] }),
    limit({ label: 'at least', value: schema['minLength'], counted: 'character' }),
    limit({ label: 'at most', value: schema['maxLength'], counted: 'character' }),
    limit({ label: 'at least', value: schema['minItems'], counted: 'item' }),
    limit({ label: 'at most', value: schema['maxItems'], counted: 'item' }),
    json.text(schema['x-appport-unit']) === undefined ? undefined : `unit: ${schema['x-appport-unit']}`,
    json.text(schema['format']) === undefined ? undefined : `format: ${schema['format']}`,
    json.text(schema['pattern']) === undefined ? undefined : `pattern: ${schema['pattern']}`,
    schema['type'] === 'integer' ? 'whole number' : undefined,
  ].filter((part) => part !== undefined);
  return [json.text(schema['description']), limits.length > 0 ? `(${limits.join(', ')})` : undefined, note].filter(Boolean).join(' ');
}

function limit({ label, value, counted }: { label: string; value: unknown; counted?: string }): string | undefined {
  if (typeof value !== 'number') return undefined;
  return counted === undefined ? `${label} ${value}` : `${label} ${value} ${counted}${value === 1 ? '' : 's'}`;
}

function withSchema({ description, schema }: { description: string; schema: JsonSchema }): string {
  const { description: _, title: __, ...rest } = schema;
  const rendered = JSON.stringify(rest);
  return rendered === '{}' ? description : [description, `JSON Schema: ${rendered.length > MAX_SCHEMA_LENGTH ? `${rendered.slice(0, MAX_SCHEMA_LENGTH)}…` : rendered}`].filter(Boolean).join(' ');
}

function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function valueAt({ values, path }: { values: Record<string, unknown>; path: string[] }): unknown {
  return path.reduce<unknown>((node, segment) => json.record(node)[segment], values);
}

function withValue({ target, path, value }: { target: Record<string, unknown>; path: string[]; value: unknown }): Record<string, unknown> {
  const [head, ...rest] = path;
  return { ...target, [head]: rest.length === 0 ? value : withValue({ target: json.record(target[head]), path: rest, value }) };
}

const PATH_SEPARATOR = '/';
const WHOLE_INPUT_KEY = 'input';
const MAX_NESTING = 3;
const MAX_SCHEMA_LENGTH = 1500;
const LONG_TEXT_LENGTH = 200;
const ANY_VALUE_NOTE = 'Any JSON value; text that is not JSON is sent as text.';
const YES_NO = [
  { label: 'Yes', value: true },
  { label: 'No', value: false },
];

export const inputForm = { fromSchema, toProperties, toInput };

export type InputForm = { kind: 'fields'; fields: FormField[]; skeleton: Record<string, unknown> } | { kind: 'whole'; field: FormField };

type JsonSchema = Record<string, unknown>;

type Choice = { label: string; value: unknown };

type FieldBase = { displayName: string; description: string; required: boolean };

type ConvertibleField = {
  key: string;
  path: string[];
  required: boolean;
  type: 'as-is' | 'any' | 'object' | 'list';
  items?: { type: string; fields: ConvertibleField[] };
};

type FormField = ConvertibleField & { property: InputPropertyMap[string] };

type ControlParams = { schema: JsonSchema; root: unknown; base: FieldBase };

type ObjectFieldsParams = {
  schema: JsonSchema;
  root: unknown;
  path: string[];
  titles: string[];
  required: boolean;
};
