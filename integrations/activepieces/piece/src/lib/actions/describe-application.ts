import { createAction, Property } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { appportClient } from '../common/client';
import { AppPortCapability, AppPortEvent, appportManifest } from '../common/manifest';

export const describeApplication = createAction({
  auth: appportAuth,
  name: 'describe_application',
  classification: 'SEARCH',
  displayName: 'Find Capabilities and Events',
  description: 'Lists what the connected application can do and which events it publishes.',
  audience: 'both',
  aiMetadata: {
    description:
      "Discover what the connected AppPort application offers: its capabilities (what each does, whether it changes anything, the permission and approval it needs) and its events. Filter with 'search' and turn on 'includeSchemas' for the exact input and output schemas. Being listed does not mean the connection is allowed to use it.",
    idempotent: true,
  },
  props: {
    search: Property.ShortText({
      displayName: 'Search',
      description: "Only what contains all of these words in its name or description, for example 'order hold'. Leave empty for everything.",
      required: false,
    }),
    includeSchemas: Property.Checkbox({
      displayName: 'Include Schemas',
      description: 'Add the JSON Schema of every input, output and event payload.',
      required: false,
      defaultValue: false,
    }),
  },
  async run({ auth, propsValue }) {
    const manifest = await appportClient.fetchManifest({ connection: auth.props });
    const words = (propsValue.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const withSchemas = propsValue.includeSchemas === true;
    return {
      application: manifest.application,
      capabilities: appportManifest
        .callableCapabilities({ manifest, readOnly: false })
        .filter((item) => matches({ item, words }))
        .map((item) => presentCapability({ item, withSchemas })),
      events: manifest.events.filter((item) => matches({ item, words })).map((item) => presentEvent({ item, withSchemas })),
    };
  },
});

function matches({ item, words }: { item: { name: string; description: string | undefined }; words: string[] }): boolean {
  const text = `${item.name} ${item.description ?? ''}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

function presentCapability({ item, withSchemas }: { item: AppPortCapability; withSchemas: boolean }) {
  return {
    capability: item.id,
    description: item.description,
    effect: item.effect,
    effects: item.effects,
    permissions: item.permissions,
    needsApproval: item.needsApproval,
    approver: item.approver,
    preconditions: item.preconditions,
    acceptsIdempotencyKey: item.acceptsIdempotencyKey,
    deprecated: item.isDeprecated,
    ...(withSchemas ? { inputSchema: item.inputSchema, outputSchema: item.outputSchema } : {}),
  };
}

function presentEvent({ item, withSchemas }: { item: AppPortEvent; withSchemas: boolean }) {
  return {
    event: item.name,
    version: item.version,
    description: item.description,
    permissions: item.permissions,
    ...(withSchemas ? { payloadSchema: item.payloadSchema } : {}),
  };
}
