# Implementation plan: universal integrations and identity (2026-12-09)

Builds on ECOSYSTEM-PLAN.md (2026-12-06) and RFC 0001; does not repeat them. Evidence for each item is in
CONFORMANCE_MATRIX.md.

## Decisions

**D-1 (resolved by the owner, 2026-12-09): AppPort Services owns durable external connections and credential
custody**, including the OAuth lifecycle for delegated integrations and durable credential references. AuthBoundry
decides whether an invocation is authorized. Provider adapters execute authorized operations. FeltKit consumes
Services instead of running competing custody. Sign-in (Google, Apple, Entra as identity) stays with AuthBoundry.

What this means in code, and what it does not yet mean:

- Services: `src/integrations` is the connection host (unchanged in role; Slice 3 added sync on top of it).
- **FeltKit migration is a dependency, not done.** FeltKit's own OAuth connection code (per RFC 0001) was not
  accessible from this session and was not changed. Until it is migrated, two OAuth hosts can exist. The migration:
  (1) inventory FeltKit's provider connections and where their tokens live; (2) for each, register the provider with
  Services and move the refresh token into Services custody (a one-time, per-connection import through a
  service-owned capability, to be designed; no bulk export of secrets through application code); (3) switch FeltKit
  call sites to `services.invoke('<provider>.<op>', { connectionId, … })`; (4) delete FeltKit's token storage and
  OAuth routes; (5) verify no token remains outside custody. Owner: FeltKit maintainers with Services support.
- AuthBoundry: no change needed for delegated integrations (it already decides capabilities); identity providers
  remain slice 5 (D-3).

**D-2: Google Cloud OAuth client and sandbox account** for a live Google run. Open.

**D-3: AuthBoundry integration** for slice 5 (identity providers). Open, narrowed. The published `@authboundry/core`
1.20.0 was inspected (no source access). The provider layer is built. Integration needs either AuthBoundry source
access to add Google and Apple connectors that verify ID tokens (its Google connector uses userinfo; it has no Apple
connector), or a published AuthBoundry API that accepts an externally verified `ExternalIdentity`.

**D-4: Microsoft test tenant and app registration** for a live Outlook run (MICROSOFT_CALENDAR.md "Live
verification"). Open. Without it Outlook stays simulator-verified.

**D-5: Slack sandbox workspace and app** (bot and user test scopes, event subscriptions to a reachable route) for a
live Slack run. Open. Also decide whether one deployment may serve several tenants from one Slack app (needs
cross-tenant event routing; today: one Slack app per tenant).

## Done

- Slice 1: integration host (commit 1c6956f).
- Slice 2: `@appport/google-calendar` + host composition tests (69ee812).
- Slice 3: `@appport/microsoft-calendar` (Graph, delegated permissions, tenant-specific authority); a shared calendar
  sync engine for both providers (subscriptions, handshake, renewal, reconciliation, normalized events, delivery
  record); the Google adapter on the same engine; Entra's scope reporting handled by an explicit policy. See
  CALENDAR_SYNC.md and MICROSOFT_CALENDAR.md.
- Slice 4: `@appport/slack` (workspace installations and person authorizations, 15 capabilities, Events API and
  interactivity) and the host extensions it needed: OAuth protocol profiles, connection account identity,
  `credential_rejected`, inbound provider events with account routing and delivery authorization. See SLACK.md.
- Slice 5 (provider layer only): `@appport/identity-providers`, a private package outside Services. It covers:
  - Google OIDC (PKCE, state, nonce);
  - Apple (ES256 client secret, form_post, private relay, first-authorization name);
  - shared JWKS and ID-token verification on `jose`;
  - the identity flow and the authority contract;
  - simulators and a reference authority test double.

  55 tests. **Not integrated into AuthBoundry (D-3); identity is not complete.** See IDENTITY_ARCHITECTURE.md.

## Next, in order

1. **Live verification** when D-2 / D-4 / D-5 are resolved: opt-in suites like Stripe's test-mode suite. Decide the Graph
   subscription lifetime, the `transactionId` claim, personal-account limits.
2. **FeltKit migration** (D-1 dependency) once its repository is accessible.
3. **Next provider on the inbound-events path** (Teams or GitHub App events) to test that `events` adapters generalize
   beyond Slack; Slack modals (`views.*`) and files if an application needs them.
4. Apply `webhooks.normalize` for providers with neither `sync` nor `events`.
5. **Slice 6**: connections and subscriptions in the management UI; one example application.
6. **Slice 5 integration** after D-3. Port or bridge the adapters into AuthBoundry and replace the reference authority
   with AuthBoundry in an end-to-end test. Then a live Google and Apple run.

Business providers (Shopify, QuickBooks, Salesforce, HubSpot) remain deferred as the directive asks.

## Blockers recorded

| Blocker | Effect |
|---|---|
| No access to AuthBoundry, FeltKit, appport core source, GitHub integration repos | slice 5 provider layer built but not integrated (no AuthBoundry connector extension point); FeltKit migration not started |
| FeltKit 0.6.1 sign-in selects accounts by verified e-mail | contradicts the identity model (never merge by e-mail); recorded, not changed (not this repository) |
| No live provider credentials (Google, Microsoft, Slack) | nothing is live-verified |
| Contract check 5 assumes a signed body + timestamp header | Google (no body) and Graph (clientState in body) deviations recorded; a contract revision is proposed in PROVIDER_CONTRACT.md |
| Services has no HTTP listener | hosts must route Graph's validation request to `integrations.handshake` themselves, and write Slack's `result.response` (challenge, interaction answer) and map `replayed` to 200 (documented) |
