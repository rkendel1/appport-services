# Provider contract: what the Services integration host requires

The contract is `appport.provider/2` from `@appport/core` 1.15.0 (RFC 0001). This document does not restate it; it
lists what the Services host additionally requires or interprets, with the code that enforces each point.

## Required by the host (`src/integrations/registry.ts`)

| Requirement | Why |
|---|---|
| `contract: "appport.provider/2"`, with `connections` or hosted (without) | v1 providers have no connection model |
| provider id matches `^[a-z][a-z0-9]{0,63}$` | AppPort capability names allow no `-` or `_` (hence `googlecalendar`) |
| every capability named `<id>.<…>`, or under the name of the contract operation it `fulfills` (`state.read` of `org.appport.durable-state`) | an application that requires a contract calls the contract's names, whichever provider is installed; two providers of one name are refused, so the host's registration says which answers |
| `allowedHosts`: exact host names, required with `connections`, refused without | egress is default-deny per provider |
| OAuth client secret given as `credential-ref:` only, redirect URI https (loopback http allowed) | no raw secrets in configuration |
| start-time credentials only for a hosted provider, each a `credential-ref:`, with the registration's `tenantId` | custody is per tenant; a connection provider's secrets belong to its connections |

## Interpreted by the host

| Field | Meaning in Services |
|---|---|
| `attributes.oauthScopes: string[]` on a capability | the person must have granted **any one** of them; else `DENIED scope_not_granted` before any request |
| `attributes.authorizationInputs: string[]` on a hosted provider's capability | those inputs are given to AuthBoundry as `input.<name>`, so a grant can name one resource |
| `connections.owners` | `person` → owned by the connecting principal; `application` → the application |
| `authorization: [...]` | session permissions inside core equal the capability's own authorization once AuthBoundry allowed it |
| `idempotency.required` | caller must send `idempotencyKey`; keys are durable and namespaced by tenant, app and connection |
| `integration.verify` / `unverifiable` | published in the manifest; an unknown outcome answers `CONFLICT effect_outcome_unknown` with a `callId` |
| `webhooks.verify` | registered as the inbound verifier for provider id; host keeps dedupe, replay, leases |
| `webhooks.normalize` | **not applied by the host yet** |
| registration `oauthProfile` (host-side, not part of the provider contract) | scope parameters per owner kind, token response parsing (with `account`), revocation for providers without RFC 7009, `sharedGrants` (never revoke a refused grant) |
| registration `events` (host-side adapter) | classification of verified inbound requests: challenge, event, interaction or ignore, with routing candidates and reported revocations; the host routes, authorizes and records |
| `ProviderError` `UNAUTHORIZED` with `details.reason: "credential_rejected"` | the provider says the token was rejected although the API answered no 401 (Slack): the connection moves to `reauthorization_required` |

## Provider author checklist

1. Declare least-privilege scopes per capability in `attributes.oauthScopes`.
2. Consequential operations: `idempotency: { required: true }`, `effect.begin()` immediately before the request, and
   either a state verification or an `unverifiable` reason. Prefer the provider's own idempotency (header, or a
   client-chosen id as Google Calendar does).
3. Map errors to `ProviderError` with **standard or namespaced codes only** (`UNAVAILABLE` is not a code; using it lost
   the provider detail in Google Calendar until a test caught it). 5xx/network on a consequential request is
   `outcome: "unknown"`.
4. Never set credential headers; never read `connection.secret()` unless the strategy declares `rawCredential`.
5. Ship a simulator and run `providerConformance`. Record any check that cannot apply, with the reason, in a test.

## Webhook deviation: providers without a signed body

`providerConformance` check 5 assumes HMAC over the body plus a timestamp. Google Calendar push has neither. Its
package binds an HMAC token to the channel id and treats channel expiry as the staleness bound; the tampered-body case
is asserted as the only failure. A future contract revision could let a provider declare "no body to sign".

Microsoft Graph is a second, different case: the credential (clientState) travels inside the body, there is no
signature header and no signed timestamp. Four check-5 cases fail by construction (bad signature via header, tampered
body reported as `malformed`, stale timestamp, missing header); they are pinned exactly in the package test, and the
verifier's own tests cover rotation, forgery and staleness (subscription expiry) the Graph way. Proposed revision: let
a provider declare its authentication model (`signed-body`, `header-token`, `body-token`) and run the cases that apply.

Slack's v0 signature is the case check 5 was written for: all webhook sub-checks pass. Slack's one deviation is in
setup: the conformance harness runs every capability on an application-owned connection when the provider allows one,
and `slack.messages.search` is person-only by design (Slack offers no search to bot tokens), so it is refused there.
The package test pins exactly that one failure. Proposed revision: let a capability declare the owner kinds it serves.
