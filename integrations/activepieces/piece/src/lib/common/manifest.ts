import { json } from './json';

function parseManifest(value: unknown): AppPortManifest | undefined {
  if (!json.isRecord(value) || value['protocol'] !== PROTOCOL) {
    return undefined;
  }
  const application = json.record(value['application']);
  const id = json.text(application['id']);
  if (id === undefined || !Array.isArray(value['capabilities'])) {
    return undefined;
  }
  const integrations = json.record(json.record(json.record(value['attributes'])[INTEGRATION_EXTENSION])['capabilities']);
  return {
    application: {
      id,
      name: json.text(application['name']) ?? id,
      version: json.text(application['version']),
      description: json.text(application['description']),
    },
    capabilities: value['capabilities'].flatMap((entry) => parseCapability({ entry, integrations })),
    events: json.list(value['events']).flatMap(parseEvent),
  };
}

function parseCapability({ entry, integrations }: { entry: unknown; integrations: Record<string, unknown> }): AppPortCapability[] {
  if (!json.isRecord(entry)) {
    return [];
  }
  const name = json.text(entry['name']);
  if (name === undefined) {
    return [];
  }
  const latest = json.integer(entry['latestVersion']);
  const definitions = json.list(entry['definitions']).filter(json.isRecord);
  return (definitions.length > 0 ? definitions : [{ ...entry, version: latest }]).flatMap((definition) => {
    const version = json.integer(definition['version']);
    if (version === undefined) {
      return [];
    }
    const integration = json.record(integrations[`${name}@${version}`]);
    const approval = json.record(integration['approval']);
    return [
      {
        id: `${name}@${version}`,
        name,
        version,
        isLatest: version === latest,
        isDeprecated: definition['deprecated'] !== undefined && definition['deprecated'] !== false,
        description: json.text(definition['description']) ?? json.text(entry['description']),
        kind: json.text(definition['kind']) ?? json.text(entry['kind']) ?? 'request',
        inputSchema: definition['inputSchema'],
        outputSchema: definition['outputSchema'],
        permissions: json.texts(definition['authorization']),
        effect: parseEffect(definition['effect']),
        acceptsIdempotencyKey: definition['idempotency'] === 'supported',
        timeoutMs: json.integer(definition['timeoutMs']),
        needsApproval: approval['required'] === true,
        approver: json.text(approval['approver']),
        effects: json
          .list(integration['effects'])
          .filter(json.isRecord)
          .flatMap((effect) => json.text(effect['description']) ?? json.text(effect['type']) ?? []),
        preconditions: json.texts(integration['preconditions']),
      },
    ];
  });
}

function parseEvent(entry: unknown): AppPortEvent[] {
  if (!json.isRecord(entry)) {
    return [];
  }
  const name = json.text(entry['name']);
  return name === undefined
    ? []
    : [
        {
          name,
          version: json.integer(entry['latestVersion']),
          description: json.text(entry['description']),
          permissions: json.texts(entry['authorization']),
          payloadSchema: entry['payloadSchema'],
        },
      ];
}

function parseEffect(value: unknown): AppPortCapability['effect'] {
  return value === 'observation' || value === 'consequential' ? value : 'unstated';
}

function callableCapabilities({ manifest, readOnly }: { manifest: AppPortManifest; readOnly: boolean }): AppPortCapability[] {
  return manifest.capabilities.filter(
    (capability) =>
      capability.kind === 'request' &&
      !capability.name.startsWith(RESERVED_PREFIX) &&
      (!readOnly || capability.effect === 'observation')
  );
}

function findCapability({ manifest, id }: { manifest: AppPortManifest; id: unknown }): AppPortCapability | undefined {
  return manifest.capabilities.find(
    (capability) => capability.id === id || (capability.name === id && capability.isLatest)
  );
}

function serves({ manifest, name }: { manifest: AppPortManifest; name: string }): boolean {
  return manifest.capabilities.some((capability) => capability.name === name && capability.version === 1);
}

const PROTOCOL = 'appport/1';
const INTEGRATION_EXTENSION = 'appport.integration/1';
const RESERVED_PREFIX = 'appport.';

export const appportManifest = { PROTOCOL, parseManifest, callableCapabilities, findCapability, serves };

export type AppPortManifest = {
  application: { id: string; name: string; version: string | undefined; description: string | undefined };
  capabilities: AppPortCapability[];
  events: AppPortEvent[];
};

export type AppPortCapability = {
  id: string;
  name: string;
  version: number;
  isLatest: boolean;
  isDeprecated: boolean;
  description: string | undefined;
  kind: string;
  inputSchema: unknown;
  outputSchema: unknown;
  permissions: string[];
  effect: 'observation' | 'consequential' | 'unstated';
  acceptsIdempotencyKey: boolean;
  timeoutMs: number | undefined;
  needsApproval: boolean;
  approver: string | undefined;
  effects: string[];
  preconditions: string[];
};

export type AppPortEvent = {
  name: string;
  version: number | undefined;
  description: string | undefined;
  permissions: string[];
  payloadSchema: unknown;
};
