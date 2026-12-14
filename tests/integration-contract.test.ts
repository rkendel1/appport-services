/**
 * The integration contract (docs/integrations/INTEGRATION_CONTRACT.md), run against the Google Calendar provider
 * (providers/google-calendar, `appport.provider/2`) hosted by the real AppPort Services integration host.
 *
 * Stand-ins, named: Google is the provider package's GoogleSimulator over loopback HTTP (no Google endpoint is contacted);
 * AuthBoundry is TestAuthority (the host's `ServiceAuthorizer` contract, answered from grants the test sets). No credential
 * is real; the simulator's tokens never leave the process.
 */
import { after, before } from 'node:test';

import { createServices, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims } from '../src/index.js';
import { channelIdFor, channelToken, createGoogleCalendarProvider, GOOGLE_AUTHORIZATION_PARAMETERS } from '../providers/google-calendar/src/index.js';
import { GoogleSimulator } from '../providers/google-calendar/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';
import { integrationContract } from './support/integration-contract.js';

const CLIENT_REF = 'credential-ref:google-oauth-client' as const;
const SIGNING_REF = 'credential-ref:googlecalendar-push-signing' as const;
// A test-only signing secret for the simulator's push channel (not a credential for any real system).
const SIGNING_SECRET = 'googlecalendar-push-signing-secret-0123456789';
const EVENTS_PATH = '/calendar/v3/calendars/primary/events';

let google: GoogleSimulator;
before(async () => { google = new GoogleSimulator(); await google.listen(); });
after(async () => { await google.close(); });

integrationContract({
  label: 'Google Calendar, simulated',
  provider: 'googlecalendar',
  contract: 'appport.provider/2',
  read: { capability: 'calendars.list', input: {} },
  write: {
    capability: 'events.create',
    input: (reference) => ({ calendarId: 'primary', reference, summary: 'Contract check', start: { dateTime: '2026-12-10T09:00:00Z' }, end: { dateTime: '2026-12-10T10:00:00Z' } }),
    method: 'POST',
    path: EVENTS_PATH,
  },
  management: ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.revoke', 'integrations.calls.read'],
  async services(grants) {
    const authority = new TestAuthority();
    for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
    const custody = new MemoryCustody();
    const seed = { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' };
    await custody.store({ reference: { secretId: 'google-oauth-client', tenantId: 'tenant-a' }, value: google.clientSecret, context: seed });
    await custody.store({ reference: { secretId: 'googlecalendar-push-signing', tenantId: 'tenant-a' }, value: SIGNING_SECRET, context: seed });
    const app = createServices({
      memory: true,
      namespace: `contract-${crypto.randomUUID()}`,
      application: 'calendar-app',
      authorizer: authority,
      credentials: custody,
      outboundDestinationPolicy: { allowPrivateNetworks: true },
      integrations: {
        providers: [{
          definition: createGoogleCalendarProvider({ oauth: google.oauth }),
          config: { apiBase: google.origin },
          allowedHosts: ['127.0.0.1'],
          oauth: { clientId: google.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://calendar-app.example/integrations/callback', authorizationParameters: { ...GOOGLE_AUTHORIZATION_PARAMETERS } },
        }],
      },
    });
    return { app, authority };
  },
  async connect(app: AppPortServices, claims: PrincipalClaims) {
    const principal = app.identify(claims)!;
    const started = await app.invoke('integrations.connect', { provider: 'googlecalendar', strategy: 'oauth2' }, { principal }) as ConnectResult & { authorizationUrl: string };
    const { code, state } = google.consent(started.authorizationUrl);
    return app.invoke('integrations.callback', { state, code }, { principal }) as Promise<IntegrationConnectionView>;
  },
  requests: () => google.requests.filter((r) => r.path.startsWith('/calendar/')).length,
  effects: (method, path) => google.requests.filter((r) => r.method === method && r.path.startsWith(path) && r.status < 300).length,
  failNext(kind, method, path) {
    google.failNext({ path, method, status: kind === 'lost' ? 503 : 400, reason: kind === 'lost' ? 'backendError' : 'invalid', ...(kind === 'lost' ? { afterApply: true } : {}) });
  },
  inbound: {
    grants: ['events.watch'],
    async register(app, claims, connection) {
      const principal = app.identify(claims)!;
      const integration = await app.webhooks.registerIntegration({ provider: 'googlecalendar', signingCredentialRef: SIGNING_REF }, principal);
      app.webhooks.registerInboundHandler('googlecalendar', async () => 'synced');
      const key = `watch-${crypto.randomUUID().slice(0, 8)}`;
      const channelId = channelIdFor('primary', key);
      await app.invoke('googlecalendar.events.watch', { connectionId: connection.id, idempotencyKey: key, input: { calendarId: 'primary', address: `https://calendar-app.example/webhooks/${integration.id}`, channelToken: channelToken(SIGNING_SECRET, channelId), ttlSeconds: 3600 } }, { principal });
      const headers = google.notification(channelId, 'exists', 1);
      return {
        deliver: () => app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers }),
        replay: () => app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers }),
        forged: () => app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: { ...headers, 'x-goog-message-number': '2', 'x-goog-channel-token': channelToken('not-the-secret-0123456789', channelId) } }),
      };
    },
  },
});
