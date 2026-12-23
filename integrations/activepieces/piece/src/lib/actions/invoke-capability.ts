import { createAction, Property } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { invocation } from '../common/invocation';
import { appportProps } from '../common/props';

export const invokeCapability = createAction({
  auth: appportAuth,
  name: 'invoke_capability',
  classification: 'WRITE',
  displayName: 'Use Capability',
  description: 'Runs one of the capabilities the connected application publishes, with the fields that capability takes.',
  audience: 'both',
  aiMetadata: {
    description:
      "Run any capability published by the connected AppPort application, including ones that change data or move equipment. Resolve 'capability' first, then 'input' for its typed fields; each capability's label says what it does and whether it needs approval. Use 'Read From Capability' when you only need information. Never repeat a call whose outcome is unknown: use 'Check Outcome' first.",
    idempotent: false,
  },
  errorHandlingOptions: {
    retryOnFailure: { hide: true, defaultValue: false },
    continueOnFailure: { hide: true, defaultValue: false },
  },
  props: {
    capability: appportProps.capability({ readOnly: false }),
    input: appportProps.input(),
    onFailure: Property.StaticDropdown({
      displayName: 'If It Does Not Succeed',
      description:
        "Stop the flow, or continue with 'outcome' set to 'rejected' (refused, nothing changed), 'failed' (nothing changed) or 'unknown' (it may have taken effect) so the next step can decide.",
      required: true,
      defaultValue: 'stop',
      options: {
        options: [
          { label: 'Stop the flow', value: 'stop' },
          { label: 'Continue with the outcome', value: 'continue' },
        ],
      },
    }),
    idempotencyKey: Property.ShortText({
      displayName: 'Idempotency Key',
      description:
        "Identifies the intent, for example '{{trigger.eventId}}-hold'. If the flow runs again with the same key, the application repeats its first answer instead of acting twice. Only for capabilities that accept a key. Inside a loop, include the item in the key. Leave empty to act anew on every run.",
      required: false,
    }),
    approvalReference: Property.ShortText({
      displayName: 'Approval Reference',
      description: 'Reference to the approval this call relies on. The application verifies it; it grants nothing by itself.',
      required: false,
    }),
    timeoutSeconds: Property.Number({
      displayName: 'Timeout (Seconds)',
      description: 'How long the application may take. Leave empty to use the limit the application publishes, or 60 seconds.',
      required: false,
    }),
  },
  async run({ auth, propsValue, run }) {
    return invocation.run({
      connection: auth.props,
      capabilityId: propsValue.capability,
      values: propsValue.input,
      readOnly: false,
      continueOnFailure: propsValue.onFailure === 'continue',
      options: {
        idempotencyKey: propsValue.idempotencyKey || undefined,
        approvalRef: propsValue.approvalReference || undefined,
        timeoutMs: propsValue.timeoutSeconds ? Math.round(propsValue.timeoutSeconds * 1000) : undefined,
        traceId: run.id,
      },
    });
  },
});
