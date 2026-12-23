import { createAction, Property } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { appportClient } from '../common/client';
import { json } from '../common/json';
import { appportManifest } from '../common/manifest';
import { appportOutcome } from '../common/outcome';

export const checkOutcome = createAction({
  auth: appportAuth,
  name: 'check_outcome',
  classification: 'READ',
  displayName: 'Check Outcome',
  description: 'Asks the application what happened to an earlier call, without running anything again.',
  audience: 'both',
  aiMetadata: {
    description:
      "Find out what happened to an earlier 'Use Capability' call by its request ID. Use it when the outcome was unknown (a timeout or lost connection) before deciding whether to repeat the call. Changes nothing and is safe to repeat; 'unrecorded' does not prove that nothing happened.",
    idempotent: true,
  },
  props: {
    requestId: Property.ShortText({
      displayName: 'Request ID',
      description: "The 'requestId' an earlier step returned, or the one shown in its error message, for example 'req_5f0c…'.",
      required: true,
    }),
  },
  async run({ auth, propsValue }) {
    const connection = auth.props;
    const target = await appportClient.discover({ connection });
    if (!appportManifest.serves({ manifest: target.manifest, name: appportClient.STATUS_CAPABILITY })) {
      throw new Error(`${target.manifest.application.name} does not answer what happened to earlier calls. Check the result in the application itself.`);
    }
    const outcome = await appportClient.status({ connection, target, query: { requestId: propsValue.requestId } });
    if (outcome.outcome !== 'succeeded') {
      throw new Error(appportOutcome.describe({ outcome, capabilityId: `${appportClient.STATUS_CAPABILITY}@1` }));
    }
    return json.record(outcome.output);
  },
});
