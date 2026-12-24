# @appport/imessage

iMessage as an AppPort provider: an application or agent finds it in the manifest, sends messages and files with a permission of their own, and receives messages, attachments and receipts as events. How Apple is reached is in the operator's configuration and nowhere else.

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

### With attachments

`imessage` carries text. `imessageProvider` carries attachments too, and needs to be told where the application keeps its files. In AppPort Services that is its [`files`](https://github.com/rkendel1/appport-services/blob/main/docs/files.md#for-providers):

```ts
import { imessageProvider } from "@appport/imessage";
import { createServices, providerFiles } from "@appport/services";

const definition = imessageProvider({ storage: providerFiles(() => services, { keepDays: 30, url: (id) => `https://app.example/files/${id}` }) });
const services = createServices({ /* … */ integrations: { providers: [{ definition, tenantId: "acme", config: {
  accounts: { support: { socket: "…", tenant: "acme" } },
  attachments: { maxBytes: 25_000_000, types: ["image/*", "video/*", "audio/*", "application/pdf"] },
} }] } });
```

| | |
|---|---|
| `attachments.maxBytes` | The largest file, in either direction. Default 100 MiB. [What a file costs in memory](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IMESSAGE.md#what-it-costs) depends on the store |
| `attachments.types` | What to take and to send. Default: everything |
| `storage` | `read` one file as the caller, `write` one as the application ([`AttachmentStorage`](src/attachments.ts)). Another host can bring its own |
| `url` (of `providerFiles`) | Where your application serves a file. AppPort carries references, not bytes, so it needs a route of its own: [`files-host.mjs`](examples/host/files-host.mjs) has one |

The account needs a `tenant`, because files belong to one. The host must be able to read and write the directory beside the bridge's socket.

## Capabilities

| Capability | Permission | |
|---|---|---|
| `imessage.accounts.list` | `imessage.read` | The accounts, and whether each is `connected`, `disconnected` or `registration_needed` |
| `imessage.recipients.resolve` | `imessage.read` | Whether people can receive iMessage. Asks Apple, sends nothing to them |
| `imessage.messages.send` | `imessage.send` | A message to one person, or to 2 to 31 as a group: a text, and with `imessageProvider` up to 10 `attachments`, or both. Needs an idempotency key |
| `imessage.messages.status` | `imessage.send` | What became of a message that you sent, by its idempotency key: for when `send` could not tell |
| `imessage.attachments.get` * | `imessage.receive` | What is known of an attachment that arrived, how far it is, and the reference to its content |
| `imessage.attachments.download` * | `imessage.receive` | Tries again for one that failed, and can wait up to 25 seconds for one that is on its way |
| `imessage.events.read` | `imessage.consume` | For the application's own consumer: the next events, released when the cursor comes back |

\* Only with `imessageProvider`. Attachments are fetched and stored without being asked for.

```ts
const sent = await client.call("imessage.messages.send",
  { account: "support", to: ["+15551234567"], text: "Your order is ready." },
  { idempotencyKey: "order-1041-ready" });
// { id: "95C10761-…", account: "support", conversation: { id: "tel:+15551234567", kind: "direct", … }, at, status: "accepted" }
```

An attachment is a file of the application that the caller may read, by the `BlobRef` that an upload or an event gave for it:

```ts
{ account: "support", to: ["+15551234567"], text: "The invoice.", attachments: [{ file: { type: "blob", id: "9603cad8-…", size: 48213, contentType: "application/pdf", digest: "sha256:…" } }] }
```

| How far a message is | How you know |
|---|---|
| Its files are with Apple | Not reported by itself. Nobody can see them before the message, and it says nothing about delivery |
| Handed to Apple, no answer yet | `imessage.messages.status`: `sending`, or `unconfirmed` once the bridge has stopped waiting |
| Accepted by Apple | `send` answers `accepted` |
| On a recipient's device | The event `imessage.message.delivered` |

| When it fails | What happened |
|---|---|
| `imessage.UNAVAILABLE`, `imessage.NOT_REACHABLE`, `imessage.NOT_SENT` | Nothing was sent to anyone |
| `imessage.UPLOAD_FAILED` | A file could not be handed to Apple, after three attempts. Nothing was sent |
| `INVALID_INPUT` (`INVALID_REQUEST` in Services) | With `details.reason`, an attachment is `empty`, `too_large`, `changed` (not what its reference describes), of a `type_not_allowed`, or begins as another type than it claims (`type_mismatch`). The message says which one. Nothing was sent |
| `NOT_FOUND` | An attachment is no file that the caller may read. Nothing was sent |
| `imessage.REJECTED` | Apple refused it |
| An unknown outcome (`effect_outcome_unknown` in Services) | It may have been sent, or still be on its way. It is not sent again by itself. Ask `imessage.messages.status` with the same key: after `not_sent`, send it with a **new** key. For the host's own records, the provider's `verify` does the same |

After a failure that sent nothing, the same key may be used again. A host ends a call after its own limit, in AppPort Services **2 minutes**. A large file on a slow line takes longer: then the outcome is unknown, the upload goes on, and `status` says how it ended.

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
| `imessage.message.received` | `id, conversation, sender, recipients, at, text, subject?, replyTo?, effect?, link?` (`url, title?, summary?, siteName?`), `attachments[]` (`id?, name, mimeType?, size?`) |
| `imessage.message.sent` | The same, for what the account's owner sent from another device |
| `imessage.message.delivered`, `imessage.message.read` | `message` (its id), `by` |
| `imessage.message.unsupported` | `message, sender, what`: `reaction`, `edit`, `unsend` or `group`. It happened; its content is not carried |
| `imessage.message.unreadable` | `message, sender`: it came, and could not be decrypted |
| `imessage.attachment.received` * | The attachment, below, with `status: "stored"` and its `file` |
| `imessage.attachment.failed` * | The same with `status: "failed"` and `failure: { reason, retryable }` |

\* Declare `imessageAttachmentEvents` too.

Every payload is `{ id, provider: "imessage", account, tenant?, type, at, data }`. Delivery is at least once with a stable `id`, which is also AppPort's `eventId`: record an event under it. Message ids are Apple's own.

### An attachment

```json
{ "id": "e134b12b52159f76444d751b7b8e0349", "message": "3746A8AD-…", "conversation": { "id": "tel:+15551234567", "kind": "direct", "participants": ["tel:+15551234567"] },
  "sender": "tel:+15551234567", "at": "2026-12-24T01:37:06.504Z", "name": "photo.png", "mimeType": "image/png", "size": 300000, "sha256": "213360db…", "status": "stored",
  "file": { "type": "blob", "id": "fe3f2002-…", "size": 300000, "contentType": "image/png", "digest": "sha256:213360db…", "url": "https://app.example/files/fe3f2002-…" },
  "details": { "uti": "public.png", "width": 640, "height": 480, "voice": false, "sticker": false } }
```

- **The message comes first and does not wait.** It lists its attachments with their ids. Each is then fetched, checked and stored, and tells of itself. One that fails changes nothing about its message.
- `status` is `waiting`, `transferring`, `stored` or `failed`. A failure is tried again after 5 seconds, 30 seconds, 2 minutes and 10 minutes, and then reported. While the bridge or Apple is away, nothing counts as a failure.
- `failure.reason`: `too_large`, `type_not_allowed`, `unsupported` (sealed in a way this version does not know), which stay so; `unavailable`, `corrupt`, `disk`, `storage_failed`, for which `imessage.attachments.download` starts again. How it ends is then a new event with a new id.
- `mimeType` and `name` are what the sender says. `file.contentType` is what is stored: the same, unless the content plainly begins as something else.
- The file is stored once, however often anything is interrupted. It belongs to `imessage:<account>`: let your policy say who may read files of that owner.
- An attachment is known for 30 days. The file stays for as long as your storage keeps it.

**Formats.** Any file, of any type. What Messages shows by itself are the usual images (JPEG, PNG, GIF, HEIC, WebP), video (MP4, QuickTime), audio (M4A, MP3, CAF, WAV) and PDF; these, TIFF, AAC, AMR, ZIP, plain text, CSV and vCard are sent under Apple's name for them, anything else as plain data. That names what is sent. How a device shows it has not been seen yet.

A person can write from an address when you wrote to their number. That is another `conversation.id`: nothing here guesses that two handles are one person.

## Not in this version

Sending effects, replies, reactions, edits, unsends, typing or read receipts; message history; managing groups. imsg implements several of them; none is offered until it has been carried through this path and tested. Looked at for rich content, and left out:

- **Link previews, sent.** Received ones are in `link`. imsg sends one only under a message id of its own choosing, so a repeated call could not be kept from sending twice. A link in `text` is sent as text.
- **Bold, italics and other formatting.** imsg can send it, but AppPort has no format for it, and this is not the place to invent one. Received formatting is dropped and the text is kept.
- **Captions of single attachments.** iMessage has none: the text beside them is the message's.
- **Audio as a voice message**, thumbnails, stickers and Live Photos as such: each file goes and comes as a file. Received ones say `voice` or `sticker` in `details`.

## Tests

```bash
npm test
```

runs the provider against a stand-in for the bridge. With the real bridge, a local courier and an application that knows only AppPort:

```bash
npm run build && cd examples/host && npm ci && npm test
```

which needs [the bridge's test programs](https://github.com/rkendel1/appport-services/tree/main/bridges/imessage#tests) and, for the host with attachments, `npm ci && npm run build` at the root of the repository. With a real account and a person who answers: [`live.mjs`](examples/host/live.mjs), and then [`live-files.mjs`](examples/host/live-files.mjs) for attachments. What it costs: [`measure.mjs`](examples/host/measure.mjs).

Apache-2.0. The bridge is not.
