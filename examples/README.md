# Examples

Use `createApiKeyService(...)` with FeltDB deployment options and then call `createApiKey`, `listApiKeys`, `getApiKey`, `revokeApiKey`, or `authenticateApiKey` from application code.

## feedback-store

`feedback-store/example.mjs`: an AppPort SDK feedback provider backed by `FeltDbFeedbackStore`, through a provider
restart. Run from the repository root after `npm run build`. Executed by `tests/feedback-example.test.ts`.

## durable-state

`durable-state/`: an application that asks for durable state by its contract (`app.mjs`), and a host that has FeltDB
answer it (`host.mjs`), in a directory or on a server. The application is the same on both. Needs Node.js 26.

```sh
npm install @appport/services @appport/feltdb @feltdb/core
node host.mjs                                 # saves in ./state
npx feltdb server --app shop                  # in another terminal: a FeltDB server, and .env.local
node --env-file=.env.local host.mjs           # saves on the server
```

On an older Node.js, npm installs an older `@appport/services` that has no providers, and does not say so.
Executed by `tests/durable-state-host.test.ts`.
