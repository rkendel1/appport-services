import { InputPropertyMap, PropertyType } from '@activepieces/pieces-framework';
import { describe, expect, it } from 'vitest';
import { inputForm } from '../src/lib/common/input-form';

function formOf(schema: unknown) {
  const form = inputForm.fromSchema(schema);
  const properties: InputPropertyMap = inputForm.toProperties(form);
  return { properties, input: (values: Record<string, unknown>) => inputForm.toInput({ form, values }) };
}

const hold = {
  type: 'object',
  properties: {
    orderId: { type: 'string', description: 'The order to hold', pattern: '^ord_' },
    reason: { type: 'string', enum: ['damaged', 'address'], default: 'damaged' },
    note: { type: 'string', maxLength: 2000 },
    until: { type: 'string', format: 'date-time' },
    priority: { type: 'integer', minimum: 1, maximum: 5 },
    notify: { type: 'boolean' },
    urgent: { type: 'boolean', default: false },
  },
  required: ['orderId', 'reason'],
  additionalProperties: false,
};

describe('fields from a JSON Schema', () => {
  it('uses the native control for each type and keeps names, required, defaults and limits', () => {
    const { properties } = formOf(hold);
    expect(Object.fromEntries(Object.entries(properties).map(([key, property]) => [key, property.type]))).toEqual({
      orderId: PropertyType.SHORT_TEXT,
      reason: PropertyType.STATIC_DROPDOWN,
      note: PropertyType.LONG_TEXT,
      until: PropertyType.DATE_TIME,
      priority: PropertyType.NUMBER,
      notify: PropertyType.STATIC_DROPDOWN,
      urgent: PropertyType.CHECKBOX,
    });
    expect(properties['orderId']).toMatchObject({ displayName: 'Order Id', required: true, description: 'The order to hold (pattern: ^ord_)' });
    expect(properties['reason']).toMatchObject({ required: true, defaultValue: 'damaged', options: { options: [{ label: 'damaged', value: 'damaged' }, { label: 'address', value: 'address' }] } });
    expect(properties['priority']).toMatchObject({ required: false, description: '(minimum 1, maximum 5, whole number)' });
  });

  it('leaves out what was not given, and keeps false and zero', () => {
    const { input } = formOf(hold);
    expect(input({ orderId: 'ord_1', reason: 'address', note: '', until: undefined, priority: 0, notify: false, urgent: false })).toEqual({
      orderId: 'ord_1',
      reason: 'address',
      priority: 0,
      notify: false,
      urgent: false,
    });
  });

  it('says the unit a number is in', () => {
    const { properties } = formOf({ type: 'object', properties: { angle: { type: 'number', 'x-appport-unit': 'deg', maximum: 90 } } });
    expect(properties['angle'].description).toBe('(maximum 90, unit: deg)');
  });

  it('turns nested objects into fields and builds them back', () => {
    const { properties, input } = formOf({
      type: 'object',
      properties: {
        shipTo: {
          type: 'object',
          title: 'Ship to',
          properties: { city: { type: 'string' }, geo: { type: 'object', properties: { lat: { type: 'number' } }, required: ['lat'] } },
          required: ['city'],
        },
        contact: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
      },
      required: ['shipTo'],
    });
    expect(Object.keys(properties)).toEqual(['shipTo/city', 'shipTo/geo/lat', 'contact/email']);
    expect(properties['shipTo/city']).toMatchObject({ displayName: 'Ship to → City', required: true });
    expect(properties['shipTo/geo/lat']).toMatchObject({ required: false, description: 'Required when Ship to → Geo is given.' });
    expect(properties['contact/email']).toMatchObject({ required: false, description: 'Required when Contact is given.' });
    expect(input({ 'shipTo/city': 'Oslo' })).toEqual({ shipTo: { city: 'Oslo' } });
    expect(input({ 'shipTo/city': 'Oslo', 'shipTo/geo/lat': 59.9, 'contact/email': 'a@b.no' })).toEqual({
      shipTo: { city: 'Oslo', geo: { lat: 59.9 } },
      contact: { email: 'a@b.no' },
    });
    expect(input({ shipTo: { city: 'Oslo' } })).toEqual({ shipTo: { city: 'Oslo' } });
  });

  it('sends a required object even when all of its own fields are optional', () => {
    const { input } = formOf({ type: 'object', properties: { options: { type: 'object', properties: { fast: { type: 'boolean' } } } }, required: ['options'] });
    expect(input({})).toEqual({ options: {} });
  });

  it('handles lists of values, of choices and of objects', () => {
    const { properties, input } = formOf({
      type: 'object',
      properties: {
        weights: { type: 'array', items: { type: 'number' } },
        days: { type: 'array', items: { type: 'string', enum: ['mon', 'tue'] } },
        lines: {
          type: 'array',
          items: {
            type: 'object',
            properties: { sku: { type: 'string' }, quantity: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } },
            required: ['sku', 'quantity'],
          },
        },
        matrix: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
      },
      required: ['lines'],
    });
    expect(properties['weights'].type).toBe(PropertyType.ARRAY);
    expect(properties['days'].type).toBe(PropertyType.STATIC_MULTI_SELECT_DROPDOWN);
    expect(properties['matrix'].type).toBe(PropertyType.JSON);
    expect(properties['lines']).toMatchObject({
      type: PropertyType.ARRAY,
      properties: { sku: { type: PropertyType.SHORT_TEXT, required: true }, quantity: { type: PropertyType.NUMBER, required: true }, tags: { type: PropertyType.JSON, required: false } },
    });
    expect(input({ weights: ['1.5', 2], days: [], lines: [{ sku: 'A', quantity: 2, tags: undefined }], matrix: [[1]] })).toEqual({
      weights: [1.5, 2],
      lines: [{ sku: 'A', quantity: 2 }],
      matrix: [[1]],
    });
    expect(input({ lines: [] })).toEqual({ lines: [] });
  });

  it('follows references, unwraps nullable types and does not loop on recursive ones', () => {
    const { properties } = formOf({
      type: 'object',
      properties: {
        sku: { $ref: '#/$defs/sku' },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        size: { type: ['integer', 'null'] },
        tree: { $ref: '#/$defs/node' },
        loop: { $ref: '#/$defs/loop' },
      },
      $defs: {
        sku: { type: 'string', description: 'Stock number' },
        node: { type: 'object', properties: { name: { type: 'string' }, child: { $ref: '#/$defs/node' } } },
        loop: { $ref: '#/$defs/loop' },
      },
    });
    expect(properties['sku']).toMatchObject({ type: PropertyType.SHORT_TEXT, description: 'Stock number' });
    expect(properties['note'].type).toBe(PropertyType.SHORT_TEXT);
    expect(properties['size'].type).toBe(PropertyType.NUMBER);
    expect(Object.keys(properties)).toEqual(['sku', 'note', 'size', 'tree/name', 'tree/child/name', 'tree/child/child/name', 'tree/child/child/child', 'loop']);
    expect(properties['tree/child/child/child'].type).toBe(PropertyType.JSON);
  });

  it('labels choices that carry a title', () => {
    const { properties } = formOf({ type: 'object', properties: { mode: { oneOf: [{ const: 1, title: 'Slow' }, { const: 2, title: 'Fast' }] } } });
    expect(properties['mode']).toMatchObject({ type: PropertyType.STATIC_DROPDOWN, options: { options: [{ label: 'Slow', value: 1 }, { label: 'Fast', value: 2 }] } });
  });

  it('asks for JSON, with the schema, when the shape cannot be a form', () => {
    const union = { oneOf: [{ type: 'object', properties: { a: { const: 1 } } }, { type: 'object', properties: { b: { const: 2 } } }] };
    const nested = formOf({ type: 'object', properties: { target: union }, required: ['target'] });
    expect(nested.properties['target']).toMatchObject({ type: PropertyType.JSON, required: true });
    expect(nested.properties['target'].description).toContain('"oneOf"');
    const whole = formOf(union);
    expect(whole.properties['input']).toMatchObject({ type: PropertyType.JSON, required: true });
    expect(whole.input({ input: { a: 1 } })).toEqual({ a: 1 });
    expect(whole.input({ input: '{"b":2}' })).toEqual({ b: 2 });
  });

  it('keeps a map of text a map, and a value of any type either JSON or text', () => {
    const { properties, input } = formOf({ type: 'object', properties: { labels: { type: 'object', additionalProperties: { type: 'string' } }, value: {} } });
    expect(properties['labels'].type).toBe(PropertyType.OBJECT);
    expect(input({ labels: { a: 'b' }, value: '12' })).toEqual({ labels: { a: 'b' }, value: 12 });
    expect(input({ labels: {}, value: 'plain' })).toEqual({ value: 'plain' });
  });

  it('shows no fields for a capability without input, and one JSON field for one that takes anything', () => {
    expect(formOf({ type: 'object', properties: {}, additionalProperties: false }).properties).toEqual({});
    expect(formOf(undefined).input({})).toEqual({});
    const open = formOf({ type: 'object' });
    expect(open.properties['input']).toMatchObject({ type: PropertyType.JSON, required: false });
    expect(open.input({})).toEqual({});
  });
});
