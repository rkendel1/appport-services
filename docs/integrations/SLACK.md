# Slack (Slice 4)

`providers/slack` (`@appport/slack` 0.1.0) hosted by the Services integration host. Proven against the package's Slack
simulator only: **nothing here has been run against Slack** (this slice excluded live verification). Every statement
below about Slack's behavior is taken from Slack's documentation as modeled by the simulator; the places where that
modeling is an assumption are listed under "Unverified assumptions".

## What a connection is

| | Workspace installation | Person authorization |
|---|---|---|
| Connection owner | `application` | `person` (the connecting principal) |
| Slack token | bot token (`xoxb-`, `token_type: bot`) | user token (`xoxp-`, `token_type: user`) |
| OAuth parameter | `scope` (bot scopes) | `user_scope` (user scopes) |
| Acts as | the app's bot user, in conversations it is a member of | the person, with what that person can see |
| Account (`connection.account`) | `{ id: team.id, name, attributes: { tokenType: bot, appId, botUserId, installerUserId, enterpriseId? } }` | `{ id: team.id, name, attributes: { tokenType: user, appId, userId } }` |

One OAuth strategy (`oauth2`) serves both: the host passes the connection's owner kind to the Slack OAuth profile,
which puts the scopes in the right parameter and reads the right token from the answer. A grant with both bot and user
scopes is never requested; a bot-only scope (`channels:join`) is not sent for a person and user-only scopes
(`search:read`, `channels:write`) are not sent for a workspace.

An installation is **not** permission to do anything. Each call is decided by AuthBoundry for the calling principal
(`slack.<capability>` on the `integration_connection` resource); the connection's granted scopes must include one the
capability declares (else `DENIED scope_not_granted`, before any request); Slack enforces membership and the rest.

Multiple workspaces: each installation is its own connection, keyed by the workspace Slack reported. The host refuses a
second connection for the same workspace by the same owner in the same tenant and application
(`CONFLICT account_already_connected`), and a reauthorization that comes back for another workspace
(`CONFLICT account_mismatch`). In both cases the tokens Slack returned are discarded, **not revoked**: Slack reissues
the workspace's existing bot token on reinstall, and revoking it would break the existing connection.

## Capabilities

| Capability | Slack method | Scopes (any of) | Effect |
|---|---|---|---|
| `slack.identity.get` | `auth.test` | — | observation |
| `slack.workspace.get` | `team.info` | `team:read` | observation |
| `slack.channels.list` | `conversations.list` | `channels:read` \| `groups:read` \| `im:read` \| `mpim:read` (Slack requires the scope of each requested type) | observation |
| `slack.channels.get` | `conversations.info` | same | observation |
| `slack.channels.members` | `conversations.members` | same | observation |
| `slack.channels.join` | `conversations.join` | `channels:join` (bot) \| `channels:write` (user) | consequential, idempotent |
| `slack.messages.send` | `chat.postMessage` (and thread replies via `threadTs`) | `chat:write` | consequential |
| `slack.messages.update` | `chat.update` | `chat:write` | consequential |
| `slack.messages.delete` | `chat.delete` | `chat:write` | consequential, idempotent (`alreadyDeleted`) |
| `slack.messages.history` | `conversations.history` | `channels:history` \| `groups:history` \| `im:history` \| `mpim:history` | observation |
| `slack.messages.replies` | `conversations.replies` | same | observation |
| `slack.messages.search` | `search.messages` | `search:read` (user token only) | observation |
| `slack.users.get` | `users.info` | `users:read` (email only with `users:read.email`) | observation |
| `slack.users.lookup` | `users.lookupByEmail` | `users:read.email` | observation |
| `slack.users.profile` | `users.profile.get` | `users.profile:read` | observation |

Consequential capabilities require an idempotency key. Slack has no idempotency key for `chat.postMessage`: the
package attaches message metadata `appport_message` with `reference` = a digest of the idempotency key, so after a
lost answer (`CONFLICT EFFECT_OUTCOME_UNKNOWN`) a caller looks for that reference with
`slack.messages.history { includeMetadata: true }` before sending again. The host never retries an unknown outcome.

**Search** is available only on person connections: Slack offers no search to bot tokens. On a workspace connection
the host refuses it before any request (`scope_not_granted`, since a workspace is never granted `search:read`), and
the provider refuses it too (`FORBIDDEN user_token_required`). Results are what that person can see; Slack's search
syntax, ranking and freshness are Slack's (results may lag new messages).

Not built: files, reactions, pins, bookmarks, user groups, admin APIs, `views.open`/`views.update` (modals),
`chat.scheduleMessage`, slash commands, Socket Mode, Enterprise Grid org-wide installs.

## Slack app configuration (what an operator sets up in api.slack.com/apps)

1. **OAuth & Permissions**: add the redirect URL exactly as the host's `oauth.redirectUri`. Add only the bot scopes and
   user scopes your application's connections will request (table above); the host requests per connection the
   scopes the caller names (`integrations.connect { scopes }`). Without `scopes`, the host requests every scope the
   strategy declares, which is over-scoping: always pass `scopes` for Slack.
2. **Token rotation** (optional, recommended): when enabled, tokens expire after 12 hours and come with refresh tokens;
   the host renews them before expiry (single flight, durable lease) and stores the rotated refresh token. Enabling
   rotation on an existing app is a one-way change at Slack.
3. **Event Subscriptions**: Request URL = the host's public route for the inbound integration (below). Subscribe to the
   bot events you need: `message.channels` (and `.groups`, `.im`, `.mpim` with their scopes), `channel_created`,
   `channel_rename`, `channel_archive`, `member_joined_channel`, `member_left_channel`, `user_change`, `team_join`,
   `team_rename`; `app_uninstalled` and `tokens_revoked` are always sent. Saving the URL sends `url_verification`, which
   the host answers.
4. **Interactivity**: Request URL = the same route (or a second route to the same inbound integration).
5. **Signing secret** (Basic Information): store it in custody and reference it from the inbound integration
   (`webhooks.registerIntegration({ provider: 'slack', signingCredentialRef })`). It is never in configuration, FeltDB or
   an application-readable record. The client secret goes in custody too (`oauth.clientSecretRef`).

Host registration:

```ts
import { createSlackProvider, slackEvents, slackOAuthProfile, SLACK_HOSTS } from '@appport/slack';

createServices({
  /* … */
  integrations: {
    providers: [{
      definition: createSlackProvider(),
      allowedHosts: [...SLACK_HOSTS],
      oauth: { clientId, clientSecretRef: 'credential-ref:slack-oauth-client', redirectUri, unrequestedScopePolicy: 'record' },
      oauthProfile: slackOAuthProfile(),
      events: slackEvents,
    }],
  },
});
```

`unrequestedScopePolicy: 'record'` is recommended: Slack reports every scope granted to the bot (or person) in that
workspace so far, not only this request's. Under `record` the connection is granted only what it asked for and the rest
is listed (`unrequestedScopes`). Under the default `refuse` such an installation fails with `scope_expansion`; the
tokens are discarded and, because the profile declares `sharedGrants`, not revoked.

## Inbound requests (Events API and interactivity)

There is no second webhook server. Slack's requests go through the existing inbound webhook intake
(`WebhookService.receiveWebhook`), with Slack's verifier registered for provider `slack`:

1. **Signature**: `X-Slack-Signature: v0=hex(HMAC-SHA256(signing secret, "v0:" + X-Slack-Request-Timestamp + ":" + raw body))`,
   constant-time, against every current signing secret. Missing headers, a bad signature, a timestamp more than five
   minutes from now, or a body that is not a Slack request are refused before the body is read; nothing is recorded,
   and the rejection is audited.
2. **Identity of the request**: Events API `event_id` (the same across Slack's retries); an interaction's `trigger_id`;
   a digest of the challenge for `url_verification`. The host deduplicates on `slack:<id>` with its durable claim:
   a request already processed is `DENIED replayed`, one being processed `PROVIDER_ERROR in_progress`.
3. **Classification** (`slackEvents`, pure): a challenge to echo; an event or interaction with the workspaces it claims
   (`team_id`, each `authorizations[].team_id`, an interaction's `team.id`) and the app (`api_app_id`); or ignored
   (`app_rate_limited`).
4. **Routing** uses only what the host recorded at authorization: the event goes to this tenant's and application's
   connections whose account is one of the claimed workspaces (and whose `appId` matches). A workspace or user id in a
   payload is a routing candidate, never authority. No match: recorded `unrouted` (acknowledged, never delivered).
5. **Delivery authorization**: per connection, AuthBoundry decides `integrations.inbound_events.deliver` for the
   inbound integration's principal (`integration:slack`) on that connection. Refused: recorded `denied`, acknowledged.
6. **Record, then deliver**: the envelope is written once per (integration, event, connection) to
   `integration_inbound_events` before any listener runs; listeners (`services.integrations.onInboundEvent`) run after
   it is durable. A listener failure marks it `delivery_failed` and fails the request, so Slack retries; the retry is
   delivered (`deliveries` counts attempts). **At least once, never exactly once**: a listener can see an event twice.
7. **Withdrawn credentials**: `app_uninstalled` moves every routed connection of that workspace to
   `reauthorization_required`; `tokens_revoked` moves the connections whose bot user or person is named. Events can
   only reduce a connection, never grant anything.

The normalized envelope (`RecordedInboundEvent`): `provider`, `account` (workspace), `connectionId`, `type`
(`slack.<event type>[.<subtype>]`, e.g. `slack.message`, `slack.message.message_changed`, `slack.block_actions`),
`occurredAt`, `receivedAt`, `eventId`, `webhookEventId` (link to the webhook evidence), `actor`, `resource`, `source`
(Slack's payload, non-authoritative, without the verification token and `response_url`), `signature: verified`,
`state` (`recorded` → `delivered` | `delivery_failed`; or `unrouted` | `denied`), `decisionId`, `reason`, `deliveries`,
`deliveredAt`, `lastError`. Applications read it with `integrations.inbound_events.read { connectionId, after }`
(cursor-ordered) through the gateway. Slack events are not forced into the calendar sync model: only the shared
primitives (webhook intake, dedupe, gateway, custody, evidence) are reused.

### The host's HTTP route

Services has no HTTP listener; the host application owns the public route and must:

```ts
async function slackRoute(req) {           // POST https://<host>/slack/<inbound integration id>
  try {
    const result = await services.webhooks.receiveWebhook({ integrationId, rawBody: req.rawBody, headers: req.headers });
    const response = result.result?.response;            // url_verification challenge or an interaction's answer
    return response ? reply(response.status, response.contentType, response.body) : reply(200);
  } catch (error) {
    if (error.code === 'DENIED' && error.details.reason === 'replayed') return reply(200); // Slack retried something done
    if (error.code === 'DENIED' || error.code === 'INVALID_REQUEST') return reply(401);
    return reply(500);                                    // Slack retries (up to 3 times)
  }
}
```

Pass the **raw** body: the signature covers the exact bytes. Answer within three seconds (Slack's deadline); slow work
belongs in a job started by a listener, not in the listener itself.

### Interactions

Block actions, view submissions, shortcuts and message actions are verified, deduplicated, routed and recorded like
events (`kind: interaction`). Slack requires the answer synchronously in the HTTP response, so the application registers
one handler per provider (`services.integrations.onInteraction('slack', handler)`), which returns
`{ status, contentType, body }` (e.g. `response_action: errors` for a view submission). There is no deferred
acknowledgment: Slack does not have one. The `response_url` in the payload (a bearer URL that can post to the
conversation for 30 minutes) is stripped before anything is stored, so deferred replies go through
`slack.messages.send` (authorized) instead. An interaction from a workspace the application did not install is
recorded `unrouted` and answered with an empty 200.

## Credential lifecycle

| Event | What happens |
|---|---|
| Install / authorize | code exchanged at `oauth.v2.access` with the client secret from custody; tokens to custody only; account, granted scopes and expiry on the connection |
| Token rotation (bot or user token) | refresh before expiry (`refreshSkewMs`), rotated refresh token stored; a rejected refresh → `reauthorization_required` |
| Slack rejects a token (`invalid_auth`, `token_revoked`, `account_inactive`, ...) | Slack answers HTTP 200 `ok:false`, never 401; the provider reports `UNAUTHORIZED credential_rejected` and the host moves the connection to `reauthorization_required` |
| `app_uninstalled` / `tokens_revoked` event | matching connections → `reauthorization_required` |
| Reauthorize | `integrations.connect { connectionId }`: same connection id; must come back for the same workspace |
| Revoke (`integrations.revoke`) | connection `revoked` first; then `auth.revoke` with the token itself (Slack has no RFC 7009 endpoint); then custody deletion. For a bot token this uninstalls nothing else, but it ends the token **every holder of it** uses (see limitations) |
| Signing secret rotation | separate from token rotation: regenerate in Slack, then store the new value in custody under the same reference. Slack switches at once and the new secret is not known beforehand, so requests in the gap are refused and Slack's retries (signed with the new secret) are accepted |
| Client secret rotation | store the new secret under the same reference |

## Unverified assumptions (no live run)

- Slack's v2 OAuth does not document PKCE. The host always sends `code_challenge`; whether Slack ignores or verifies it
  is not established. Protection relies on the single-use state and the client secret, as Slack documents.
- The refresh-grant answer for **user** tokens: the profile reads `authed_user` first and falls back to top-level fields.
- Message metadata on `chat.postMessage` and `include_all_metadata` on `conversations.history`, and that metadata is
  returned for the app's own messages.
- `conversations.join` answering `warning: already_in_channel` for a channel already joined.
- `tokens_revoked` listing bot user ids under `tokens.bot`.
- Error codes the mapping relies on (`not_in_channel`, `missing_scope` with `needed`, `not_allowed_token_type`).

## Operational limitations

- **One Slack app per inbound integration.** Slack sends every event of an app to one Request URL signed with one
  secret, so a single inbound integration (one tenant) receives them; events route only to that tenant's connections.
  A multi-tenant deployment needs one Slack app per tenant, or a future cross-tenant router (not built).
- **Shared bot tokens.** Slack issues one bot token per app per workspace. If two tenants of one deployment install the
  same Slack app into the same workspace they hold the same token, and either revoking it ends it for both. Use one
  Slack app per tenant.
- Enterprise Grid org-wide installations are refused at the token response (`enterprise_install_unsupported`).
- `app_rate_limited` notices are ignored (visible as accepted webhooks); Slack drops events while an app is limited.
- Listeners and interaction handlers must answer within three seconds.
- Slash commands are refused by the verifier (`malformed`): not supported.
- Rate limits are surfaced (`RATE_LIMITED`, `retryAfterMs`), not queued.
- Live verification: not done. A first live run needs a Slack sandbox workspace and an app with test scopes (decision D-5 in IMPLEMENTATION_PLAN.md).

## Evidence

| Suite | Tests |
|---|---|
| `providers/slack/test/provider.test.ts` (package, simulator) | 17: conformance (one pinned deviation), declarations, OAuth parameters/token parsing/errors/rotation/revocation, identity, channels, messages, search, users, errors, signatures, interactions, classification, simulator deliveries |
| `tests/slack-host.test.ts` (host + simulator over loopback) | 17: multiple workspaces, bot vs user, least privilege, organization isolation, duplicate/mismatched workspace, rotation and rejection, revocation, rate limits and lost answers, Events API routing/dedupe/signatures/staleness, unrouted, denied, at-least-once retry, interactions, withdrawn credentials, signing-secret rotation, refused shared grant not revoked |
