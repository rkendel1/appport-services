# Unified integration: surfaces and the two proofs

**Status: designed. Nothing in this document is implemented unless it says so.** It plans how Boundry reaches people
where they already work (Outlook, Microsoft Teams, Google Workspace, Slack, the browser, the desktop) and how outside
systems reach Boundry, using one contract: [INTEGRATION_CONTRACT.md](INTEGRATION_CONTRACT.md). It does not introduce
another contract, credential store, authority, event bus or evidence store.

"Teams" below means **Microsoft Teams**. Boundry's own product called Teams (Multiplayer) is named Multiplayer here.

## 1. Two directions, one contract

| Direction | What happens | Contract pieces used |
|---|---|---|
| **Outbound** (Boundry reaches a service) | A Boundry application, or EVE, calls a provider capability such as `slack.messages.send`. The source system stays authoritative and enforces its own access with the connection's credential. | `appport.provider/2` provider, a Services connection (custody, lifecycle), an AuthBoundry decision at each call, effect evidence (`started → completed \| failed`, `unknown` kept), inbound events through `ProviderWebhooks` |
| **Inbound** (a host surface reaches Boundry) | Something running inside Outlook, Teams, Slack, a browser or a desktop calls a Boundry application's AppPort capability. The Boundry application is authoritative. | The application's AppPort manifest (`/.well-known/appport`), the `appport/1` envelope, the application's own authorization (AuthBoundry), the `authorizationDecision` on success, AppPort evidence |

A surface is a **consumer**. It holds no authority by being installed. It discovers what the application publishes,
and each consequential call is decided at the call for the person or agent it carries.

## 2. What exists today (verified in B0, and in this branch)

| Piece | State |
|---|---|
| Provider contract, connections, custody, gateway, evidence, inbound verification | Implemented and tested. Host-level invariants I1–I10 pass for Google Calendar and Microsoft Calendar against simulators (`tests/integration-contract*.test.ts`). |
| Providers | Google Calendar, Microsoft Calendar (Outlook calendar), Slack, Stripe. All are simulator-tested. Stripe has an opt-in test-mode suite. None has recorded live evidence. |
| AppPort capability consumption by EVE | An adapter exists in org-agent (`feltkit/_appport.ts`; `docs/appport-adapter/`). It was checked against a real `@appport/server` (9/9). It is not yet wired into EVE's discovery and invocation. |
| Browser extension target, MCP, `/appport`, public `/v1` APIs, signed outbound webhooks, `@appport/client` | Implemented in FeltKit, AppPort and Services. |
| Desktop transports | `@appport/transport-electron` and `-tauri` exist. No Boundry application ships a desktop build. |
| Outlook add-in, Teams app, Slack app surface (commands, modals) | **Absent.** |
| Microsoft Teams provider (chats, channels, messages) | **Absent.** |
| Google Workspace beyond Calendar (Gmail, Drive) | **Absent.** |
| Shared person identity across applications | Decided (AuthBoundry owns the organization principal), not implemented. |
| Production agent credentials | Decided (AuthBoundry `aga_`), not implemented. |
| Live provider tenants (D-2 Google, D-4 Microsoft, D-5 Slack) | Open. |

## 3. Shared prerequisites

These block both proofs. The order matters: each step uses the one before it.

| # | Prerequisite | Owner | Why the proofs need it |
|---|---|---|---|
| P1 | **Shared person identity: a person signed in through Microsoft is the same Boundry principal everywhere.** AuthBoundry maps an external account (Entra object id plus tenant id) to the organization principal, and each FeltKit application maps that principal to its local account. | authboundry, feltkit | Proof A: an Outlook add-in arrives with a Microsoft identity, not a Boundry session. Proof B: a Teams message must be attributed to the Boundry person who sent it. |
| P2 | **Production agent credentials.** AuthBoundry issues `aga_` credentials, and FeltKit verifies them. | authboundry, feltkit | EVE as a consumer in Proof B, and EVE as one of the two consumers in every acceptance test. |
| P3 | **D-1 completed: one connection host.** FeltKit applications use Services' connection host and custody, not FeltKit's vault. | appport-services, feltkit | Teams delegated tokens are a person's. They must live in one custody with one revocation path. |
| P4 | **D-4: a Microsoft 365 developer tenant and an Entra app registration** (redirect URIs, delegated permissions, admin consent where required), with test accounts. | operator | Any live Microsoft evidence. Until then everything is simulator-only and labeled so. |
| P5 | **A reachable HTTPS endpoint for notifications** (Graph change notifications need a public URL with validation), on a non-production host. | operator | Teams inbound events. |
| P6 | **EVE wired to AppPort** (`feltkit/apps.ts` discovery and invocation through `_appport.ts`). | org-agent | EVE consumes the same capabilities as any application. |

## 4. Proof A: an Outlook workflow invokes a Boundry capability

**Outcome.** A person reading a message in Outlook (web or desktop) opens a Boundry add-in pane. They choose an
action, for example "add to the meeting's decisions" in Meetings or "create a commitment" in Collab Space. The
Boundry application performs it as that person, under that person's authorization. The record is in the Boundry
application, attributed to the person, and its evidence carries the AuthBoundry decision. Outlook stays authoritative
for the message. Boundry stores a reference to it (the message's internet message id and a link) and not a copy.

**Design.**
1. **Surface.** An Office add-in (Outlook, mail read surface) using the unified manifest (JSON) where the target
   clients support it. Its task pane is a page served by the Boundry application's own origin (a FeltKit page). There
   is no separate add-in backend: the pane is a consumer of the application's AppPort manifest.
2. **Identity.** The pane obtains a Microsoft token for the signed-in person through Office single sign-on (nested app
   authentication). It exchanges that token, once, at AuthBoundry for a short-lived Boundry principal session bound to
   that application (P1). The token is not passed in a URL or kept in browser storage. The pane keeps the session in
   memory, or in a cookie where the Office webview allows a first-party cookie, and sends it on each AppPort call. If
   no mapping exists, the pane says the person is not linked, and nothing is invoked.
3. **Invocation.** The pane reads `/.well-known/appport`, shows only capabilities the person may invoke (presentation
   only; discovery is not permission), and sends the `appport/1` envelope with an idempotency key and a correlation id.
   The application decides at the call.
4. **Message context.** The pane reads the current item through Office.js (subject, internet message id, item link).
   If the capability needs the body, the Boundry application fetches it through the person's Microsoft connection
   (P3), under its own decision. The pane does not post the body.
5. **Outcomes.** The pane shows `succeeded` only on the application's success answer. A refusal, a failure and an
   unknown outcome are shown differently. After `unknown`, the pane offers "check" (a read of the record by
   idempotency key), not "retry".

**Owning repositories and order.**
1. authboundry: external-account mapping and the token exchange (P1).
2. feltkit: accept an AuthBoundry-issued principal session for a person mapped from Microsoft; serve the add-in pane
   and manifest as an application target (beside the browser extension target).
3. The Boundry application (Meetings first, because its AppPort manifest is already proven): one capability with a
   `messageRef` input (an existing resource-ref shape, collab-space `resource-ref` contract).
4. appport-services: Microsoft mail read capability on the existing Microsoft provider package or a sibling
   (`microsoftmail.messages.get`), only if step 3 needs the body.

**Acceptance tests.**

| Test | Real or stand-in |
|---|---|
| A1: the add-in manifest validates with Microsoft's validator and sideloads into Outlook on the web in the D-4 tenant. | Real (needs P4) |
| A2: a linked person invokes the capability from the pane. The record exists in the application, attributed to that person, with `authorizationDecision.decisionId` equal to the id AuthBoundry recorded. | Real Outlook, real AuthBoundry |
| A3: an unlinked Microsoft account gets "not linked" and no AuthBoundry decision is recorded for a call. | Real |
| A4: a person without the capability is refused (`FORBIDDEN`) and nothing is written, though the capability is in the manifest. | Real |
| A5: revoking the person's session or delegation at AuthBoundry refuses the next call from an already-open pane (stale discovery). | Real |
| A6: the same action twice with the same idempotency key creates one record. | Real |
| A7: a deadline exceeded during a consequential call shows "unknown", and a later check finds the actual outcome. | Stand-in allowed: a slow capability |
| A8: no Microsoft or Boundry token appears in a URL, in `localStorage` or `sessionStorage`, in a log or in evidence. | Scan of the browser profile and logs |
| A9: the stored reference resolves back to the message in Outlook, and no message body is stored unless the capability declares it. | Real |

Before P1 and P4, A2–A7 can be demonstrated in a browser harness that loads the pane with an Office.js stand-in. That
result is a stand-in demonstration and must be reported as one, not as an Outlook proof.

## 5. Proof B: an authorized consumer uses Teams capabilities, including direct messages

**Outcome.** An authorized consumer (a deterministic Boundry application and EVE, on the same capabilities) reads and
sends Microsoft Teams messages, in channels and in one-to-one and group chats (direct messages), as a connected
person. Teams is authoritative. Who can read a chat, who is in it and whether a message was delivered are Teams'
answers, obtained at call time with that person's delegated token. Boundry keeps no copy of a chat's membership or
access list. It may keep a reference (chat id, message id) and the evidence of its own calls.

**Design.**
1. **Provider.** A new `@appport/microsoft-teams` package in `providers/`, built on the same `appport.provider/2`
   contract and the same Entra OAuth strategy as `@appport/microsoft-calendar`. Owner `person`, delegated permissions
   only for the first version: no application permissions, so the provider can reach only what that person can
   reach. The package must pass `providerConformance` and the host-level I1–I10 harness before anything else is built
   on it.
2. **Capabilities.** These are proposed. Each name, scope and endpoint must be checked against Microsoft Graph
   documentation when the package is written.

   | Capability | Effect | Graph call (v1.0) | Delegated scope |
   |---|---|---|---|
   | `microsoftteams.chats.list` | observation | `GET /me/chats` | `Chat.ReadBasic` or `Chat.Read` |
   | `microsoftteams.chats.messages.list` | observation | `GET /chats/{chat-id}/messages` | `Chat.Read` |
   | `microsoftteams.chats.messages.send` | consequential, idempotency required | `POST /chats/{chat-id}/messages` | `ChatMessage.Send` |
   | `microsoftteams.chats.create` (one-to-one) | consequential | `POST /chats` with `chatType: oneOnOne` | `Chat.Create` |
   | `microsoftteams.channels.messages.list` | observation | `GET /teams/{team-id}/channels/{channel-id}/messages` | `ChannelMessage.Read.All` (needs admin consent) |
   | `microsoftteams.channels.messages.send` | consequential, idempotency required | `POST /teams/{team-id}/channels/{channel-id}/messages` | `ChannelMessage.Send` |
   | `microsoftteams.subscriptions.{create,renew,delete}` | consequential | Graph `subscriptions` on a chat's or channel's messages | as the resource |

   Graph has no idempotency key for message sends. The provider therefore declares `unverifiable` for sends, as
   `@appport/slack` does for `messages.send`. A lost answer is `unknown`, and settlement reads the chat for the client
   reference it attached. It is never retried blindly.
3. **Inbound.** Graph change notifications on chat and channel messages arrive at Services' webhook intake. The
   provider's `ProviderWebhooks.verify` checks the subscription's client state and validation tokens. Where a
   subscription includes resource data, it also decrypts and checks the signed content. A notification is a signal
   ("pull now"). The host reads the message through the person's connection and does not trust the payload's ids for
   routing.
4. **Consumers.**
   - A deterministic Boundry application calls the capabilities through FeltKit and Services.
   - EVE calls the same capabilities through its AppPort adapter (P6) as an agent with a delegation from the person
     (P2). EVE cannot use a person's connection without a delegation (invariant I6).
5. **Direct messages specifically.** A DM is a `oneOnOne` chat.
   - Reading it requires the connected person to be a member, which Teams enforces.
   - Sending creates the chat if needed (`chats.create`), then sends as the person.
   - EVE posting into a person's DM on their behalf is allowed only with a delegation scoped to that capability and
     resource (the chat id). The message is attributed in Boundry evidence to EVE acting for the person.
   - A bot identity (Bot Framework) that messages people as itself is a **separate** surface with its own app
     registration. It is out of scope for this proof.

**Owning repositories and order.**
1. appport-services: `providers/microsoft-teams`, with a Graph Teams simulator (the existing `GraphSimulator` pattern),
   package tests, `providerConformance`, and an I1–I10 fixture (`tests/integration-contract-teams.test.ts`).
2. appport-services: webhook verification and subscription renewal for Teams notifications.
3. authboundry: capability declarations for the new capabilities in the consuming application's contract snapshot;
   delegation scoped to a chat id.
4. org-agent: EVE consumes them through the AppPort adapter (after P6).
5. Optional surface: a Teams personal app (tab) that hosts a Boundry page. It is the same pattern as the Outlook
   pane (Teams SSO, then exchange at AuthBoundry, then AppPort calls) and uses no Teams-specific backend.

**Acceptance tests.**

| Test | Real or stand-in |
|---|---|
| B1: the Teams provider passes `providerConformance` and I1–I10. | Simulator (labeled) |
| B2: a connected person lists their chats and reads a DM's messages. The result equals what Teams shows that person. | Real (P4) |
| B3: a second test person not in the DM is refused by Teams (403 from Graph) through their own connection. Boundry records `failed` with a normalized error and does not substitute its own answer. | Real |
| B4: the application and EVE both send into the same DM through the same capability. Each message is attributed in Boundry evidence to its caller (EVE as acting for the person), with an AuthBoundry decision id. | Real (needs P1, P2, P6) |
| B5: EVE without a delegation is refused before any Graph request. After the delegation is revoked, EVE's next send is refused though it still holds the listing and the chat id. | Real AuthBoundry; Graph untouched |
| B6: removing the person from a group chat in Teams makes the next read fail at Teams. Boundry does not serve a cached answer. | Real |
| B7: a send whose answer is lost is `unknown`, and settlement finds whether the message was posted. It is never reported `succeeded` before that. | Stand-in allowed: a dropped connection |
| B8: a change notification with a wrong client state or a replayed validation is refused. A valid one causes one read through the person's connection. | Real Graph notifications (P5) |
| B9: disconnecting the person's Microsoft connection revokes custody. The next call is refused before any request, and Teams' own sign-in state is unchanged. | Real |
| B10: no access token, refresh token or message body appears in logs or evidence. Message bodies appear only in the capability's answer. | Scan |

## 6. The other surfaces

| Surface | Plan | Owning repos | Depends on | Acceptance (first test) |
|---|---|---|---|---|
| **Outlook / Microsoft 365 (outbound)** | Calendar exists. Add mail read and send on the existing Microsoft provider pattern, delegated only. | appport-services | P3, P4 | I1–I10 with a mail fixture, then a live read in the D-4 tenant |
| **Outlook add-in** | Proof A. | feltkit, authboundry, application | P1, P4 | A1–A9 |
| **Microsoft Teams** | Proof B, then an optional Teams tab using the same pane pattern. | appport-services, authboundry, org-agent | P1–P6 | B1–B10 |
| **Google Workspace** | Calendar exists. Gmail and Drive providers on the same contract, delegated, with D-2 for live runs. A Workspace add-in (Gmail side panel) uses the Proof A pattern with Google sign-in mapped through shared person identity. | appport-services, feltkit, authboundry | D-2, P1, P3 | I1–I10 for each provider; a live calendar read under D-2 |
| **Slack** | Provider and events exist. Add the app surface: slash commands and shortcuts are inbound requests, verified by Slack's signature (already in `@appport/slack` webhooks), mapped to a Boundry principal through shared person identity, then turned into an AppPort call to the application. Modals render the capability's input schema. | appport-services, authboundry | D-5, P1 | A slash command invokes a capability as the mapped person, and an unmapped Slack user is refused |
| **Browser extension** | It exists as a FeltKit target. Make it a generic AppPort consumer: it reads a Boundry application's manifest and invokes with the person's session, using no new authority. | feltkit | none beyond today | The existing extension e2e, plus a stale-discovery refusal |
| **Desktop** | Use the existing Electron and Tauri transports. A desktop shell is a consumer like the browser. The session stays in the OS credential store and never in files. | appport, feltkit | none | One capability invoked through the Electron transport with the same decision evidence as HTTP |
| **Public APIs, webhooks, SDKs** | `/appport` and `/.well-known/appport` are the public API. `@appport/client` and `@appport/sdk` are the SDKs. Services' signed outbound webhooks are the event feed. Document one example per language at the contract boundary and add no product-specific SDK. | appport, appport-services | none | A third-party client in another language calls a capability with an API key, and evidence matches |
| **FeltKit-native experiences** | An application's own pages call its own capabilities through `ctx` and `/appport`. EVE inside an application (`@feltdb/feltkit/eve`) should read the same manifest rather than a third representation (`feltkit-capabilities.json`). | feltkit | P6 | The embedded agent and the page invoke the same capability with the same evidence shape |

## 7. Dependency order

1. P4/D-2/D-5 tenants (operator). These can start now and unblock only live evidence.
2. P1 and P2. These are the gate for every inbound surface and for EVE as a person's delegate.
3. P3 (D-1 one connection host).
4. P6 (EVE wired to AppPort). The adapter exists, so wiring can start before P2 with a script-issued session (stand-in).
5. Proof B provider work (simulator first, I1–I10). This can start now: it needs only the existing contract.
6. Proof A pane and exchange (after P1).
7. Live runs of A and B (after P4, P5).
8. The other surfaces, in the order of §6, each gated on its first acceptance test.

## 8. Limitations and risks

- Every Microsoft endpoint, permission name and notification behavior in §5 must be confirmed against current Graph
  documentation and a real tenant. Some chat-message APIs and subscriptions have licensing or consent requirements
  that may change the scope of B2–B8.
- Teams message sends are not idempotent at Graph. Exactly-once is not achievable. The design gives "at most one
  unless verified", with `unknown` until settled.
- Office webviews differ in cookie and storage behavior. The pane may have to hold the session in memory only, which
  means re-exchanging it when the pane reloads.
- Shared person identity changes identity semantics in every application. Until it lands, no inbound surface can attribute an action to a
  Boundry person, and nothing in Proof A can be shown live.
- Receipts are unsigned. A consumer can show the decision id but cannot verify it offline.
- Evidence remains in several stores (Services effect evidence, provider call records, AppPort evidence, AuthBoundry
  decisions). The correlation id joins them, but no store enforces it.
