import { createAction } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { invocation } from '../common/invocation';
import { appportProps } from '../common/props';

export const readCapability = createAction({
  auth: appportAuth,
  name: 'read_capability',
  classification: 'READ',
  displayName: 'Read From Capability',
  description: 'Gets information from a capability the application declares as read-only. Capabilities that change something cannot be selected or run here.',
  audience: 'both',
  aiMetadata: {
    description:
      "Get information (look up, list, query a status or sensor) from the connected AppPort application. Only runs capabilities the application itself declares as observations, so it is safe to call and to repeat. Resolve 'capability' first, then 'input' for its typed fields. Use 'Use Capability' for anything that changes something.",
    idempotent: true,
  },
  props: {
    capability: appportProps.capability({ readOnly: true }),
    input: appportProps.input(),
  },
  async run({ auth, propsValue, run }) {
    return invocation.run({
      connection: auth.props,
      capabilityId: propsValue.capability,
      values: propsValue.input,
      readOnly: true,
      continueOnFailure: false,
      options: { traceId: run.id },
    });
  },
});
