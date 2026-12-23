import { InputPropertyMap, MarkdownVariant, Property } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { appportClient } from './client';
import { inputForm } from './input-form';
import { json } from './json';
import { AppPortCapability, appportManifest } from './manifest';

function capability({ readOnly }: { readOnly: boolean }) {
  return Property.Dropdown({
    auth: appportAuth,
    displayName: 'Capability',
    description: readOnly
      ? 'The capability to read from. Lists only the ones the application declares as observations.'
      : 'The capability to use, as published by the connected application.',
    required: true,
    refreshers: [],
    options: async ({ auth }) => {
      if (!auth) {
        return { disabled: true, options: [], placeholder: 'Connect an AppPort application first' };
      }
      try {
        const manifest = await appportClient.fetchManifest({ connection: auth.props });
        const capabilities = appportManifest.callableCapabilities({ manifest, readOnly });
        return {
          disabled: false,
          options: capabilities.map((item) => ({ label: labelOf({ item, all: capabilities }), value: item.id, description: item.description })),
          placeholder: capabilities.length === 0 ? `${manifest.application.name} publishes no ${readOnly ? 'read-only ' : ''}capabilities` : undefined,
        };
      } catch (error) {
        return { disabled: true, options: [], placeholder: error instanceof Error ? error.message : 'The application could not be reached' };
      }
    },
  });
}

function input() {
  return Property.DynamicProperties({
    auth: appportAuth,
    displayName: 'Input',
    description: 'The fields the selected capability takes.',
    required: true,
    refreshers: ['capability'],
    props: async ({ auth, capability: id }): Promise<InputPropertyMap> => {
      if (!auth || !id) {
        return {};
      }
      const manifest = await appportClient.fetchManifest({ connection: auth.props });
      const selected = appportManifest.findCapability({ manifest, id });
      if (selected === undefined) {
        return {
          [ABOUT_KEY]: Property.MarkDown({ value: `${manifest.application.name} no longer publishes this capability.`, variant: MarkdownVariant.WARNING }),
        };
      }
      return {
        [ABOUT_KEY]: Property.MarkDown({
          value: aboutOf(selected),
          variant: selected.needsApproval || selected.isDeprecated ? MarkdownVariant.WARNING : MarkdownVariant.INFO,
        }),
        ...inputForm.toProperties(inputForm.fromSchema(selected.inputSchema)),
      };
    },
  });
}

function events({ required }: { required: boolean }) {
  return Property.MultiSelectDropdown({
    auth: appportAuth,
    displayName: 'Events',
    description: 'Which events start the flow. Leave empty for every event the access token may observe.',
    required,
    refreshers: [],
    options: async ({ auth }) => {
      if (!auth) {
        return { disabled: true, options: [], placeholder: 'Connect an AppPort application first' };
      }
      try {
        const manifest = await appportClient.fetchManifest({ connection: auth.props });
        return {
          disabled: false,
          options: manifest.events.map((event) => ({ label: summarize({ name: event.name, description: event.description, notes: [] }), value: event.name })),
          placeholder: manifest.events.length === 0 ? `${manifest.application.name} publishes no events` : undefined,
        };
      } catch (error) {
        return { disabled: true, options: [], placeholder: error instanceof Error ? error.message : 'The application could not be reached' };
      }
    },
  });
}

function labelOf({ item, all }: { item: AppPortCapability; all: AppPortCapability[] }): string {
  const hasSiblings = all.filter((other) => other.name === item.name).length > 1;
  return summarize({
    name: hasSiblings ? `${item.name} v${item.version}` : item.name,
    description: item.description,
    notes: [
      item.effect === 'observation' ? 'read-only' : undefined,
      item.needsApproval ? 'needs approval' : undefined,
      item.isDeprecated ? 'deprecated' : undefined,
    ],
  });
}

function summarize({ name, description, notes }: { name: string; description: string | undefined; notes: (string | undefined)[] }): string {
  const shown = notes.filter((note) => note !== undefined);
  const short = description !== undefined && description.length > MAX_LABEL_DESCRIPTION ? `${description.slice(0, MAX_LABEL_DESCRIPTION)}…` : description;
  return `${name}${short === undefined ? '' : ` — ${short}`}${shown.length === 0 ? '' : ` (${shown.join(', ')})`}`;
}

function aboutOf(item: AppPortCapability): string {
  const effect = {
    observation: 'Reads only. Changes nothing.',
    consequential: 'Changes something outside this flow.',
    unstated: 'The application does not say whether this changes anything. Treat it as if it does.',
  };
  const lines = [
    item.description,
    `**Effect:** ${effect[item.effect]}${item.effects.length === 0 ? '' : ` ${item.effects.join(' ')}`}`,
    item.permissions.length === 0 ? undefined : `**Permission needed:** ${item.permissions.map((permission) => `\`${permission}\``).join(', ')}`,
    item.needsApproval ? `**Needs approval**${item.approver === undefined ? '' : ` by ${item.approver}`} before it runs.` : undefined,
    item.preconditions.length === 0 ? undefined : `**Before you use it:** ${item.preconditions.join(' ')}`,
    item.acceptsIdempotencyKey ? 'Accepts an idempotency key, so a repeated call with the same key has one effect.' : undefined,
    item.isDeprecated ? 'This version is deprecated.' : undefined,
  ];
  return lines.filter((line) => line !== undefined).join('\n\n');
}

function valuesOf(value: unknown): Record<string, unknown> {
  return json.record(value);
}

const ABOUT_KEY = '/about';
const MAX_LABEL_DESCRIPTION = 90;

export const appportProps = { capability, input, events, valuesOf };
