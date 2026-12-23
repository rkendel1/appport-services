import { PieceAuth, Property } from '@activepieces/pieces-framework';
import { appportClient } from './common/client';

export const appportAuth = PieceAuth.CustomAuth({
  displayName: 'AppPort Application',
  description:
    'Connects to one AppPort application. Its capabilities and events are read from the application itself, so nothing else has to be configured.',
  required: true,
  props: {
    baseUrl: Property.ShortText({
      displayName: 'Application URL',
      description:
        "Address of the AppPort application, for example 'https://orders.example.com'. It must serve '/.well-known/appport'. Use https unless the application runs on your own network.",
      required: true,
    }),
    accessToken: PieceAuth.SecretText({
      displayName: 'Access Token',
      description:
        'Bearer token the application issued to you. The application decides what this token may do each time a capability is used. Leave empty only if the application accepts anonymous callers.',
      required: false,
    }),
    webhookSecret: PieceAuth.SecretText({
      displayName: 'Webhook Signing Secret',
      description:
        "Only needed for the 'Event Delivered' trigger: the secret the application signs its webhook deliveries with.",
      required: false,
    }),
  },
  validate: async ({ auth }) => {
    try {
      await appportClient.fetchManifest({ connection: auth });
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : 'The application could not be reached.',
      };
    }
  },
});
