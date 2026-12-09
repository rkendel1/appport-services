# Implementation plan: universal integrations and identity (2026-12-09)

Builds on ECOSYSTEM-PLAN.md (2026-12-06) and RFC 0001; does not repeat them. Evidence for each item is in
CONFORMANCE_MATRIX.md.

## Decisions needed from the owner

**D-1 (blocking further providers): which host owns per-person connections.** RFC 0001's owner decision put
connection hosting in FeltKit; this initiative says AppPort Services owns durable connections. Both now have an
implementation (FeltKit's per RFC 0001, not inspected here; Services' in `src/integrations`). Options:
(a) Services is authoritative; FeltKit consumes connections by invoking Services capabilities and retires its OAuth
code; (b) FeltKit remains authoritative and `src/integrations` is withdrawn; (c) both, for different deployments,
sharing one tested OAuth module. Recommendation: (a), because Services already owns custody, the gateway and inbound
webhooks, and the directive names it; but it requires changing FeltKit, which this session could not see.

**D-2: Google Cloud OAuth client and sandbox account** for a live run (extends DEC-5 sandbox). Without it Google
Calendar stays simulator-verified.

**D-3: AuthBoundry access** for slice 5 (identity providers).

## Done

- Slice 1: integration host (commit 1c6956f).
- Slice 2: `@appport/google-calendar` + host composition tests.

## Next, in order

1. **Close Google Calendar gaps** (small): apply `webhooks.normalize` in the host and deliver normalized events to
   the inbound handler; a job that re-watches channels before expiry (uses existing jobs/scheduler, DEC-3); a scope
   expansion test with Google's `include_granted_scopes`.
2. **Live verification** once D-2 is resolved: one opt-in suite like Stripe's test-mode suite.
3. **Slice 3: Outlook (Microsoft Graph calendar)**. Expected host changes: none beyond configuration (Entra uses
   `client_secret_post`, rotates refresh tokens, tenant-specific endpoints → provider factory takes tenant). Graph
   change notifications need a validation-token handshake on subscription creation: the inbound webhook path must
   answer a GET/POST challenge; that is a host change to plan.
4. **Slice 4: Slack**. Bot tokens (application-owned) and user tokens; signing secret v0 HMAC fits check 5 directly.
5. **Slice 6**: connections page in the management UI; one example application.
6. **Slice 5** after D-3.

Business providers (Shopify, QuickBooks, Salesforce, HubSpot) remain deferred as the directive asks.

## Blockers recorded

| Blocker | Effect |
|---|---|
| No access to AuthBoundry, FeltKit, appport core source, GitHub integration repos | slice 0 audit is partial; slice 5 not started; D-1 cannot be resolved from code |
| No live provider credentials | nothing is live-verified |
| Contract check 5 assumes signed bodies | Google deviation recorded; a contract revision is proposed in PROVIDER_CONTRACT.md |
