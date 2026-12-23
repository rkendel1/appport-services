import { appportClient, AppPortConnection, Discovered, InvocationOptions } from './client';
import { inputForm } from './input-form';
import { appportManifest } from './manifest';
import { appportOutcome } from './outcome';
import { appportProps } from './props';

async function run({ connection, capabilityId, values, readOnly, continueOnFailure, options }: RunParams): Promise<InvocationResult> {
  const target = await reach({ connection, continueOnFailure });
  if ('unreachable' in target) {
    return {
      outcome: 'failed',
      output: null,
      error: { code: 'NOT_SENT', message: target.unreachable, details: undefined },
      application: null,
      capability: capabilityId,
      requestId: null,
    };
  }
  const capability = appportManifest.findCapability({ manifest: target.manifest, id: capabilityId });
  if (capability === undefined || !appportManifest.callableCapabilities({ manifest: target.manifest, readOnly: false }).includes(capability)) {
    throw new Error(`${target.manifest.application.name} does not publish a capability ${capabilityId} that can be used in a flow.`);
  }
  if (readOnly && capability.effect !== 'observation') {
    throw new Error(`${capability.id} was not run: ${target.manifest.application.name} does not declare it as read-only. Use the 'Use Capability' action for it.`);
  }
  if (options.idempotencyKey !== undefined && !capability.acceptsIdempotencyKey) {
    throw new Error(`${capability.id} was not run: it does not accept an idempotency key, so a repeated run could act twice. Remove the key to run it anyway.`);
  }
  const outcome = await appportClient.invoke({
    connection,
    target,
    capability,
    input: inputForm.toInput({ form: inputForm.fromSchema(capability.inputSchema), values: appportProps.valuesOf(values) }),
    options,
  });
  if (outcome.outcome !== 'succeeded' && !continueOnFailure) {
    throw new Error(appportOutcome.describe({ outcome, capabilityId: capability.id }));
  }
  const { requestId, decision } = outcome;
  return {
    outcome: outcome.outcome,
    output: outcome.outcome === 'succeeded' ? outcome.output : null,
    error: outcome.outcome === 'succeeded' ? null : outcome.error,
    application: target.manifest.application.id,
    capability: capability.id,
    requestId,
    ...(decision === undefined ? {} : { authorizationDecision: decision }),
  };
}

async function reach({ connection, continueOnFailure }: { connection: AppPortConnection; continueOnFailure: boolean }): Promise<Discovered | { unreachable: string }> {
  try {
    return await appportClient.discover({ connection });
  } catch (error) {
    if (!continueOnFailure) {
      throw error;
    }
    return { unreachable: error instanceof Error ? error.message : 'The application could not be reached.' };
  }
}

export const invocation = { run };

type RunParams = {
  connection: AppPortConnection;
  capabilityId: string;
  values: unknown;
  readOnly: boolean;
  continueOnFailure: boolean;
  options: InvocationOptions;
};

type InvocationResult = {
  outcome: 'succeeded' | 'rejected' | 'failed' | 'unknown';
  output: unknown;
  error: { code: string; message: string; details: Record<string, unknown> | undefined } | null;
  application: string | null;
  capability: string;
  requestId: string | null;
  authorizationDecision?: Record<string, unknown>;
};
