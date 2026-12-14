/**
 * The integration contract (docs/integrations/INTEGRATION_CONTRACT.md), run against the Microsoft (Outlook) Calendar
 * provider (providers/microsoft-calendar, `appport.provider/2`) hosted by the real AppPort Services integration host: the
 * same harness as Google Calendar, so the invariants are the contract's and not one provider's.
 *
 * Stand-ins, named: Microsoft Graph and Entra are the provider package's GraphSimulator over loopback HTTP (no Microsoft
 * endpoint is contacted); AuthBoundry is TestAuthority. Inbound change notifications (Graph subscriptions with a
 * validation handshake) are covered by tests/microsoft-calendar-host.test.ts and are not repeated here (I10 is omitted).
 */
import { after, before } from 'node:test';

import { createServices, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims } from '../src/index.js';
import { createMicrosoftCalendarProvider, MICROSOFT_ADDITIONAL_SCOPES } from '../providers/microsoft-calendar/src/index.js';
import { GraphSimulator } from '../providers/microsoft-calendar/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';
import { integrationContract } from './support/integration-contract.js';

const TENANT_ID = '8eaef023-2b34-4da1-9baa-8bc8c9d6a490';
const CLIENT_REF = 'credential-ref:microsoft-oauth-client' as const;

let graph: GraphSimulator;
before(async () => {
  graph = new GraphSimulator({ tenant: TENANT_ID, previouslyConsented: ['User.Read'] });
  await graph.listen();
  graph.linkOrigin = graph.origin;
});
after(async () => { await graph.close(); });

const tomorrow = (hour: number) => ({ dateTime: new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000 + hour * 3_600_000).toISOString().slice(0, 19), timeZone: 'UTC' });

integrationContract({
  label: 'Microsoft Calendar, simulated',
  provider: 'microsoftcalendar',
  contract: 'appport.provider/2',
  read: { capability: 'calendars.list', input: {} },
  write: {
    capability: 'events.create',
    input: (reference) => ({ calendarId: 'default', reference, subject: 'Contract check', start: tomorrow(9), end: tomorrow(10) }),
    method: 'POST',
    // calendarPath('default') is /me/calendar: the default calendar's events collection.
    path: '/v1.0/me/calendar/events',
  },
  management: ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.revoke', 'integrations.calls.read'],
  async services(grants) {
    const authority = new TestAuthority();
    for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
    const custody = new MemoryCustody();
    await custody.store({ reference: { secretId: 'microsoft-oauth-client', tenantId: 'tenant-a' }, value: graph.clientSecret, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
    const app = createServices({
      memory: true,
      namespace: `contract-ms-${crypto.randomUUID()}`,
      application: 'calendar-app',
      authorizer: authority,
      credentials: custody,
      outboundDestinationPolicy: { allowPrivateNetworks: true },
      integrations: {
        providers: [{
          definition: createMicrosoftCalendarProvider({ tenant: TENANT_ID, authority: graph.origin }),
          config: { apiBase: graph.origin },
          allowedHosts: ['127.0.0.1'],
          oauth: {
            clientId: graph.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://calendar-app.example/integrations/callback',
            additionalScopes: [...MICROSOFT_ADDITIONAL_SCOPES],
            unrequestedScopePolicy: 'record',
          },
        }],
      },
    });
    return { app, authority };
  },
  async connect(app: AppPortServices, claims: PrincipalClaims) {
    const principal = app.identify(claims)!;
    const started = await app.invoke('integrations.connect', { provider: 'microsoftcalendar', strategy: 'oauth2' }, { principal }) as ConnectResult & { authorizationUrl: string };
    const { code, state } = graph.consent(started.authorizationUrl);
    return app.invoke('integrations.callback', { state, code }, { principal }) as Promise<IntegrationConnectionView>;
  },
  requests: () => graph.requests.filter((r) => r.path.startsWith('/v1.0/')).length,
  effects: (method, path) => graph.requests.filter((r) => r.method === method && r.path.startsWith(path) && r.status < 300).length,
  failNext(kind, method, path) {
    graph.failNext({ path, method, status: kind === 'lost' ? 503 : 400, code: kind === 'lost' ? 'serviceNotAvailable' : 'ErrorInvalidRequest', ...(kind === 'lost' ? { afterApply: true } : {}) });
  },
});
