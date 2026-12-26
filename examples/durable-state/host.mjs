// The host. It decides that the durable state of its applications is FeltDB: a directory, or a server when FELTDB_URL names one.
//
//   node host.mjs                                       in ./state
//   npx feltdb server --app shop                        (another terminal, once) a FeltDB server, and this folder's .env.local
//   node --env-file=.env.local host.mjs                 on that server; the application is the same
import feltdb from '@appport/feltdb';
import { createServices } from '@appport/services';
import { createFeltDB } from '@feltdb/core';
import { visit } from './app.mjs';

const TENANT = 'shop';
const { FELTDB_URL: url, FELTDB_TOKEN: key } = process.env;

const db = createFeltDB({ path: './services' }); // what Services itself keeps: which requests were made, and what became of them
const services = createServices({
  db, application: 'shop',
  // Stand-ins for what your host has: AuthBoundry decides who may do what, and a secret manager holds the key.
  authorizer: { authorize: async (request) => ({ ...request, decision_id: crypto.randomUUID(), allowed: ['host', 'web'].includes(request.subject.id) }) },
  credentials: { withSecret: async ({ reference }, use) => use({ value: key, secretId: reference.secretId, version: 1 }) },
  servicePrincipal: { principalId: 'host' },
  integrations: {
    log: console, // why a provider did not start is said here
    providers: [{ definition: feltdb, tenantId: TENANT, ...(url ? { config: { url }, credentials: { key: 'credential-ref:state' } } : { config: { path: './state' } }) }],
  },
});
await services.integrations.startProviders(); // fails here, with the reason, when the server refuses the key

const principal = services.identify({ principalId: 'web', principalType: 'service', tenantId: TENANT });
const state = (capability, input, idempotencyKey) => services.invoke(capability, { input, idempotencyKey }, { principal });

console.log(`home was visited ${await visit(state, 'home')} times, says ${url ?? './state'}`);
await services.integrations.close();
await db.close();
