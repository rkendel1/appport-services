# Integration inventory (2026-12-09)

What exists, where, and with what evidence. "Tested" means a test in this repository exercises it; "simulated" means
the test runs against a local stand-in, never the real provider. Nothing in this inventory has been verified against a
real provider account (no live credentials were available in this environment).

## Repositories inspected

| Repository | Inspected | How |
|---|---|---|
| rkendel1/appport-services | yes | cloned, full read of relevant code, all suites run |
| @appport/core 1.14.0, testing 1.7.0, protocol 1.8.0, schema 1.2.2, authorization 1.4.0 | yes | published packages (npm) and their `.d.ts`/`.js` |
| rkendel1/appport (core source, github integration) | **no** | outside this session's repository scope |
| AuthBoundry | **no** | outside scope; only its contract as consumed by Services (`ServiceAuthorizer`) was read |
| FeltKit (`@feltdb/feltkit`) | **no** (source) | known only through RFC 0001 §1's citations (`oauth-credentials.ts`, `integrations.ts`) |
| GitHub integration (`@appport/github` 1.0.2) | **no** (source) | published; not exercised here |

Consequence: claims about AuthBoundry, FeltKit and the GitHub integration below are taken from documents in this
repository, not from their code. They are marked "per RFC 0001".

## Infrastructure (this repository)

| Capability | Location | Status |
|---|---|---|
| Capability gateway (PEP: principal → tenant/app → key restrictions → AuthBoundry → single-use context → custody → evidence) | `src/authority/gateway.ts` | tested (pre-existing) |
| Secret custody, `credential-ref:` references | `src/credentials/*`, `src/authority/*` | tested (pre-existing) |
| Outbound HTTP (destination validation, pinned IP, no redirects, bounded) | `src/outbound/*` | tested (pre-existing) |
| Inbound webhooks: durable intake, replay store, claim/lease, poison, provider verifiers | `src/webhooks/service.ts` | tested (pre-existing) |
| Jobs with service principal and `enqueuedBy` | `src/jobs/*` | tested (pre-existing) |
| **Integration host**: provider registry, connection lifecycle, OAuth 2.0 + PKCE, renewal, revocation, provider calls through the gateway | `src/integrations/*` | **new**, tested with a loopback OAuth server (`tests/integration-host.test.ts`, 20 tests) |
| **OAuth protocol profiles** (non-RFC token endpoints, scope parameters, revocation methods), connection **account identity**, `credential_rejected` for APIs without HTTP 401, `lastUsedAt` / `lastEventAt` | `src/integrations/oauth.ts`, `service.ts`, `models.ts` | **new (Slice 4)**, tested through Slack |
| **Inbound provider events** for providers without a sync adapter: account routing, delivery authorization, durable envelope, listeners, synchronous interactions | `src/integrations/inbound-events.ts` | **new (Slice 4)**, tested through Slack (`tests/slack-host.test.ts`) |

## Providers

| Provider | Package | Owner | Strategy | Status |
|---|---|---|---|---|
| Stripe | `providers/stripe` (`@appport/stripe` 0.1.0) | application | API key | simulated (pre-existing, 59 tests); hosted by FeltKit per RFC 0001, not yet by the Services integration host |
| **Google Calendar** | `providers/google-calendar` (`@appport/google-calendar` 0.1.0) | person | OAuth 2.0 + PKCE | **new**, simulated (14 package tests + 7 host + 2 sync host tests) |
| **Microsoft Outlook Calendar** | `providers/microsoft-calendar` (`@appport/microsoft-calendar` 0.1.0) | person | OAuth 2.0 + PKCE, Entra tenant-specific, delegated permissions | **new**, simulated (15 package tests + 10 host tests) |
| **Slack** | `providers/slack` (`@appport/slack` 0.1.0) | application (workspace installation, bot token) and person (user token) | OAuth 2.0 v2 via the Slack OAuth profile | **new**, simulated (17 package tests + 17 host tests) |
| GitHub | `@appport/github` 1.0.2 (other repo) | — | — | exists per RFC 0001; not inspected, unchanged |
| Microsoft Graph beyond calendar, Teams, Gmail, Drive, OneDrive, Notion | — | — | — | **not started** |
| GitLab, Bitbucket, Linear, Jira, Sentry | — | — | — | **not started** |
| Shopify, QuickBooks, Salesforce, HubSpot | — | — | — | **not started** (deliberately deferred) |

## Identity providers

| Provider | Status |
|---|---|
| Google Sign-In, Apple Sign-In | **provider adapters built** in `packages/identity-providers` (simulator-verified, not live, not yet integrated into AuthBoundry). See IDENTITY_ARCHITECTURE.md |
| AuthBoundry 1.20.0 (published package; source checked 2026-12-11) | Working Google redirect login via userinfo (no ID-token verification); Apple declared, not implemented. Connectors are compiled into its runtime; the published server has no external extension point |
| FeltKit 0.6.1 | its own Google/GitHub/OIDC sign-in; reads userinfo; **selects the account by verified e-mail** (conflicts with the identity model) |
| Microsoft Entra, GitHub OAuth (sign-in), generic OIDC, SAML | not implemented here; AuthBoundry's to own |

## Overlaps found

1. **Two per-person OAuth hosts.** RFC 0001 (owner decision 2026-12-06) placed connection hosting in FeltKit, which per
   the RFC already implements PKCE, single-flight renewal and RFC 7009 revocation (`runtime/oauth-credentials.ts`).
   This initiative's directive says AppPort Services owns durable connections; the Services integration host built
   here follows the directive. Until the owner decides which host is authoritative (or that FeltKit consumes Services'
   connections), there are two implementations. See IMPLEMENTATION_PLAN.md, decision D-1.
2. **Stripe vendors tarballs** (`providers/stripe/vendor`) although `@appport/core` 1.14.0 is now published. Not
   changed here (out of scope; it works).
