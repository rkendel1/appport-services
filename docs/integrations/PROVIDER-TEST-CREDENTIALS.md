# Provider sandbox and test-mode credentials: the process

How a provider package is validated against a real provider (Stripe test mode, a Shopify development store, a
QuickBooks sandbox, a Slack test workspace) repeatably and without exposing secrets. Applies to every
`@appport/<provider>` package.

## Rules

1. **Test or sandbox credentials only.** A package's real-provider suite refuses any credential its
   `environments.detect` classifies as live (Stripe: `sk_live_`, `rk_live_`). There is no flag to override this in
   tests.
2. **Secrets never appear in code, files, logs, chat, environment variables or CI output.** Tests print account ids
   and object ids (non-secret), never keys or tokens.
3. **Secrets are injected at the network boundary.** In the cloud sessions used for development, each sandbox
   credential is a *network secret* of a **dedicated environment** (not the Default environment shared by every
   session). The environment's proxy attaches it to requests for the provider's API host only (e.g.
   `api.stripe.com`). The test process sends a placeholder in the provider's expected format (e.g.
   `sk_test_placeholder`), which the proxy replaces; the real value never enters the process.
4. **Requested through the secure form.** A credential is added with the session's credential request form (or the
   environment's settings by the owner), never pasted into a conversation.
5. **Opt-in suites.** A real-provider suite runs only when explicitly selected
   (`APPPORT_PROVIDER_SANDBOX=<provider>`), and is skipped otherwise. CI runs simulator suites only, unless a
   sandbox job is configured with the same injection mechanism.
6. **Clean up.** A suite deletes or voids what it creates where the provider allows, and tags every object it
   creates with a run id in metadata so leftovers are identifiable.
7. **Rotate.** Sandbox credentials are scoped to the minimum the suite needs (Stripe: a restricted test key with
   the resources the suite touches), expire or are rotated at least quarterly, and are revoked when a provider is
   retired.

## Steps for a run

1. Owner: create the provider's sandbox account and a scoped test credential.
2. Owner: add it as a network secret for the provider's API host on the dedicated environment (or approve the
   session's credential request form).
3. Run the provider's sandbox suite in a session on that environment:
   `APPPORT_PROVIDER_SANDBOX=<provider> npm run test:sandbox -w providers/<provider>`.
4. The suite writes an evidence file `docs/evidence/providers/<provider>/<date>-<run id>.md`: provider, mode,
   account id, package version and commit, host and contract versions, each test with its result, objects created
   and cleaned up, and anything not verified.
5. The evidence file is reviewed and committed with the provider's release.

## Webhooks with a real provider

A provider can only deliver webhooks to a reachable HTTPS endpoint; a development container is not one. Until a
disposable deployed test application exists for each provider:
- signature verification is validated with the provider's documented algorithm on payloads signed in the test
  (simulator), and **real event payloads** are validated by fetching them through the provider's events API in
  sandbox mode and running `normalize` on them;
- **end-to-end delivery from the provider is recorded as Not verified** until run against a deployed test endpoint.

## Status

| Provider | Sandbox account | Credential on the dedicated environment | Last sandbox run |
|---|---|---|---|
| Stripe | not provided | not provided | none |
