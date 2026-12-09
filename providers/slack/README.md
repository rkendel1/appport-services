# @appport/slack

Slack as an `appport.provider/2` provider package: workspace installations (bot tokens) and person authorizations
(user tokens); channels, messages and threads, users, search; signed Events API and interactivity requests. The host
(AppPort Services) runs OAuth, holds the tokens and the signing secret in custody, authorizes every call and every
inbound delivery with AuthBoundry and records evidence; this package never sees a client secret, token or signing
secret except the signing secret inside the host's verification callback.

**Status: verified against the included Slack simulator only.** Not run against Slack. See
`docs/integrations/SLACK.md` in the repository for Slack app configuration, scopes, event subscriptions, the host's
HTTP route, credential lifecycle and known limitations.

## Registering with a Services host

```ts
import { createSlackProvider, slackEvents, slackOAuthProfile, SLACK_HOSTS } from "@appport/slack";

const services = createServices({
  // authorizer, credentials, …
  integrations: {
    providers: [{
      definition: createSlackProvider(),
      allowedHosts: [...SLACK_HOSTS],
      oauth: { clientId: SLACK_CLIENT_ID, clientSecretRef: "credential-ref:slack-oauth-client", redirectUri: "https://app.example/integrations/callback", unrequestedScopePolicy: "record" },
      oauthProfile: slackOAuthProfile(),   // Slack's scope parameters, token response and auth.revoke
      events: slackEvents,                 // Events API / interactivity classification for the host's inbound intake
    }],
  },
});
```

## Connect a workspace

```ts
const { connection, authorizationUrl } = await services.invoke("integrations.connect",
  { provider: "slack", owner: "application", scopes: ["channels:read", "channels:join", "channels:history", "chat:write"] },
  { principal });
// Send the administrator to authorizationUrl. On the redirect:
const installed = await services.invoke("integrations.callback", { state, code }, { principal });
// installed.account → { id: "T…", name: "Acme", attributes: { tokenType: "bot", appId, botUserId, installerUserId } }
```

A person's own authorization (user token, e.g. for search) is `owner: "person"` with user scopes (`["search:read"]`).

## Send a message, list channels, read messages

```ts
const call = (capability: string, input: unknown, idempotencyKey?: string) =>
  services.invoke(capability, { connectionId: installed.id, input, ...(idempotencyKey ? { idempotencyKey } : {}) }, { principal });

const { items } = await call("slack.channels.list", { types: ["public_channel"] });
await call("slack.channels.join", { channel: items[0].id }, "join-general");
const sent = await call("slack.messages.send", { channel: items[0].id, text: "Deploy started" }, "deploy-42-start");
await call("slack.messages.send", { channel: items[0].id, text: "Step 1 done", threadTs: sent.ts }, "deploy-42-step-1");
const { messages } = await call("slack.messages.history", { channel: items[0].id, limit: 20 });
const thread = await call("slack.messages.replies", { channel: items[0].id, threadTs: sent.ts });
```

## Subscribe to events and handle one

```ts
// The signing secret lives in custody; the integration only references it.
const inbound = await services.webhooks.registerIntegration({ provider: "slack", signingCredentialRef: "credential-ref:slack-signing-secret" }, principal);
// Slack app settings: Event Subscriptions and Interactivity Request URL = https://app.example/slack/<inbound.id>
// (the route calls services.webhooks.receiveWebhook with the raw body and writes result.result?.response; see SLACK.md).

services.integrations.onInboundEvent(async (event) => {
  // event.type "slack.message", event.account "T…", event.connectionId, event.actor, event.resource, event.source
  if (event.type === "slack.message") await enqueueTriage(event.connectionId, event.eventId); // your code; keep it fast: Slack waits 3 s
});

services.integrations.onInteraction("slack", (event) =>
  ({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "Approved" }) }));

// Or read the durable record (cursor-ordered):
const { events, next } = await services.invoke("integrations.inbound_events.read", { connectionId: installed.id }, { principal });
```

## Revoke

```ts
await services.invoke("integrations.revoke", { connectionId: installed.id }, { principal }); // auth.revoke, then custody deletion
```

## Testing

```ts
import { SlackSimulator, createSlackHarness, simulatorConnection, simulatorInstall } from "@appport/slack/testing";
```

`SlackSimulator` models OAuth v2 (bot and user scopes, cumulative grants, optional token rotation, `auth.revoke`,
uninstall), the Web API subset above (scopes, membership, paging, rate limits, faults including lost answers), signed
Events API deliveries with retries, `url_verification` and interactions. It can also listen on loopback HTTP for host
tests. Simulator results are not evidence about Slack.
