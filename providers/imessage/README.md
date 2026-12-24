# @appport/imessage

iMessage as an AppPort provider: an application or agent finds it in the manifest, sends messages with a permission of their own, and receives messages and receipts as events. How Apple is reached is in the operator's configuration and nowhere else.

It is an ordinary `appport.provider/2` provider for AppPort Services or any other AppPort host. It holds no Apple credential: each account is connected by a separate [bridge process](https://github.com/rkendel1/appport-services/tree/main/bridges/imessage), which has its own license.

> **Not yet run against Apple.** Everything below is tested against a local stand-in for Apple's servers. Apple offers no iMessage API and can block an account that uses this. Setting up an account needs Apple hardware. Read [IMESSAGE.md](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IMESSAGE.md) first.

## Configure

```ts
import { imessage } from "@appport/imessage";

createServices({
  // …
  integrations: {
    providers: [{
      definition: imessage, tenantId: "acme",
      config: { accounts: { support: { socket: "/var/lib/imessage/support/appport/bridge.sock", tenant: "acme" } } },
    }],
  },
});
await services.integrations.startProviders();
```

An account with a `tenant` exists for that tenant only. Without one it exists only for callers that work in no tenant. For a host of your own, see [`examples/host`](examples/host/host.mjs).

## Capabilities

| Capability | Permission | |
|---|---|---|
| `imessage.accounts.list` | `imessage.read` | The accounts, and whether each is `connected`, `disconnected` or `registration_needed` |
| `imessage.recipients.resolve` | `imessage.read` | Whether people can receive iMessage. Asks Apple, sends nothing to them |
| `imessage.messages.send` | `imessage.send` | A text message to one person, or to 2 to 31 as a group. Needs an idempotency key |
| `imessage.events.read` | `imessage.consume` | For the application's own consumer: the next events, released when the cursor comes back |

```ts
const sent = await client.call("imessage.messages.send",
  { account: "support", to: ["+15551234567"], text: "Your order is ready." },
  { idempotencyKey: "order-1041-ready" });
// { id: "95C10761-…", account: "support", conversation: { id: "tel:+15551234567", kind: "direct", … }, at, status: "accepted" }
```

`accepted` means that Apple took it. `imessage.message.delivered` says when it reached a device.

| When it fails | What happened |
|---|---|
| `imessage.UNAVAILABLE`, `imessage.NOT_REACHABLE`, `imessage.NOT_SENT` | Nothing was sent to anyone |
| `imessage.REJECTED` | Apple refused it |
| An unknown outcome (`effect_outcome_unknown` in Services) | It may have been sent. It is not sent again by itself. The provider's `verify` looks up what became of it, and `messageId({ principalId, idempotencyKey, account })` gives its id beforehand |

AppPort Services passes `account` to the policy, so a grant can name one account (`input.account`). It passes no lists, so a grant cannot be limited to certain recipients.

## Events

`publishImessageEvents` moves the provider's events into the application's own, and confirms each only after it was kept. It is for accounts of no tenant, because everyone with `imessage.receive` sees an application's events. For an account of one tenant, read `imessage.events.read` as a service of that tenant and store what it returns before passing the cursor back.

```ts
import { imessageEvents, publishImessageEvents } from "@appport/imessage";

createApplication({ events: [...imessageEvents], eventLog, /* … */ });
void publishImessageEvents({ read: (input) => call("imessage.events.read", input), emit: (e) => application.emit(e), signal });
```

| Event (`imessage.receive`) | `payload.data` |
|---|---|
| `imessage.message.received` | `id, conversation, sender, recipients, at, text, subject?, replyTo?, link?, attachments[]` |
| `imessage.message.sent` | The same, for what the account's owner sent from another device |
| `imessage.message.delivered`, `imessage.message.read` | `message` (its id), `by` |
| `imessage.message.unsupported` | `message, sender, what`: `reaction`, `edit`, `unsend` or `group`. It happened; its content is not carried |
| `imessage.message.unreadable` | `message, sender`: it came, and could not be decrypted |

Every payload is `{ id, provider: "imessage", account, tenant?, type, at, data }`. Delivery is at least once with a stable `id`, which is also AppPort's `eventId`: record an event under it. Message ids are Apple's own.

A person can write from an address when you wrote to their number. That is another `conversation.id`: nothing here guesses that two handles are one person.

## Not in this version

Sending attachments, effects, replies, reactions, edits, unsends, typing or read receipts; the content of received attachments; message history; managing groups. imsg implements several of them; none is offered until it has been carried through this path and tested.

## Tests

```bash
npm test
```

runs the provider against a stand-in for the bridge. With the real bridge, a local courier and an application that knows only AppPort:

```bash
npm run build && cd examples/host && npm ci && npm test
```

which needs [the bridge's test programs](https://github.com/rkendel1/appport-services/tree/main/bridges/imessage#tests). With a real account and a person who answers: [`examples/host/live.mjs`](examples/host/live.mjs).

Apache-2.0. The bridge is not.
