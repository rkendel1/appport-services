# @appport/imessage

iMessage as an AppPort provider: an application or agent finds it in the manifest, sends messages and files, reacts to them, answers, edits and takes back, reads conversations and manages groups, each with a permission of its own, and receives messages, what is done to them, attachments, receipts and changes of groups as events. It can see who has a message, who read it and who types, and say so for the account. How Apple is reached is in the operator's configuration and nowhere else.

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
| `imessage.accounts.list` | `imessage.read` | The accounts, whether each is `connected`, `disconnected` or `registration_needed`, and [what else can be done](#what-works-now) with it now |
| `imessage.recipients.resolve` | `imessage.recipients.resolve` | Whether people can receive iMessage, by phone number or email address, and the handle each has here. Asks Apple, sends nothing to them |
| `imessage.messages.send` | `imessage.send` | A message `to` one person, or to 2 to 31 as a group, or into a `conversation` by its id: a text, and with `imessageProvider` up to 10 `attachments`, or both. Needs an idempotency key |
| `imessage.messages.reply` | `imessage.messages.reply` | [Answers one message](#what-is-done-to-a-message), with a text, and with `imessageProvider` attachments. Needs an idempotency key, like the next three |
| `imessage.messages.react` | `imessage.messages.react` | Reacts to a message, or takes the account's reaction away |
| `imessage.messages.edit` | `imessage.messages.edit` | Changes the text of a message that the account sent |
| `imessage.messages.unsend` | `imessage.messages.unsend` | Takes a message back that the account sent |
| `imessage.messages.status` | `imessage.send` | What became of a message that you sent, by its idempotency key: for when `send` could not tell. With `capability`, of anything else here that needs such a key |
| `imessage.messages.delivery` | `imessage.messages.delivery` | [Who has a message](#who-has-it-who-read-it-who-types) that you sent, person by person |
| `imessage.messages.read.receipts` | `imessage.messages.read.receipts` | Who has said that they read a message, person by person, and whether the account has |
| `imessage.messages.read.mark` | `imessage.messages.read.mark` | Tells a message's sender that the account has read it. Needs an idempotency key |
| `imessage.presence.typing` | `imessage.presence.typing` | Who types to the account now, and waits up to 25 seconds for a change |
| `imessage.presence.typing.start`, `.stop` | `imessage.presence.typing.send` | Shows people that the account types, or has stopped. Needs an idempotency key |
| `imessage.conversations.list` | `imessage.conversations.read` | The conversations [that this account's device has seen](#conversations), the last heard of first; `kind`, `limit`, `cursor` |
| `imessage.conversations.get` | `imessage.conversations.read` | One of them: kind, name, how many are in it, whether the account still is, Apple's id of it |
| `imessage.conversations.participants` | `imessage.participants.read` | Who is in it |
| `imessage.participants.get` | `imessage.conversations.read` and `imessage.participants.read` | The conversations that someone is in |
| `imessage.groups.create` | `imessage.groups.create` and `imessage.send` | [A new group](#groups), begun by its first message. Needs an idempotency key |
| `imessage.groups.participants.add`, `.remove` | `imessage.groups.modify` | Other people in a group. Needs an idempotency key |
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
| On a recipient's device | The event `imessage.message.delivered`, or [`imessage.messages.delivery`](#who-has-it-who-read-it-who-types) |

| When it fails | What happened |
|---|---|
| `imessage.UNAVAILABLE`, `imessage.NOT_REACHABLE`, `imessage.NOT_SENT` | Nothing was sent to anyone |
| `imessage.UPLOAD_FAILED` | A file could not be handed to Apple, after three attempts. Nothing was sent |
| `INVALID_INPUT` (`INVALID_REQUEST` in Services) | With `details.reason`, an attachment is `empty`, `too_large`, `changed` (not what its reference describes), of a `type_not_allowed`, or begins as another type than it claims (`type_mismatch`). The message says which one. Nothing was sent |
| `NOT_FOUND` | An attachment is no file that the caller may read. Nothing was sent |
| `imessage.UNKNOWN_CONVERSATION`, `imessage.NOT_A_MEMBER` | This account's device has seen nothing of the conversation, or the account is no longer in it. Nothing was sent |
| `imessage.NOT_A_GROUP`, `imessage.ALREADY_IN_GROUP`, `imessage.NOT_IN_GROUP`, `imessage.GROUP_TOO_SMALL`, `imessage.GROUP_TOO_LARGE`, `imessage.BUSY` | [A change of a group](#groups) that cannot be made as things are. Nothing was sent |
| `imessage.NOT_OFFERED`, `imessage.UNKNOWN_MESSAGE`, `imessage.MESSAGE_UNSENT`, `imessage.NOT_OWN_MESSAGE`, `imessage.UNSUPPORTED_MESSAGE`, `imessage.TOO_LATE`, `imessage.EDITED_TOO_OFTEN`, `imessage.REACTION_NOT_SUPPORTED` | [What cannot be done to a message](#when-it-cannot-be-done). Nothing was sent |
| `imessage.OWN_MESSAGE`, `imessage.SUPERSEDED` | [The account wrote it itself; another call about typing came later](#saying-it-for-the-account). Nothing was sent |
| `imessage.REJECTED` | Apple refused it |
| An unknown outcome (`effect_outcome_unknown` in Services) | It may have been sent, or still be on its way. It is not sent again by itself. Ask `imessage.messages.status` with the same key: after `not_sent`, send it with a **new** key. For the host's own records, the provider's `verify` does the same |

What is known beyond the code is in the error's `details`: `recipients` who cannot be reached or cannot see an emoji, Apple's `status`, or `why`. Through AppPort Services the code is `details.reason`, and these are in `failureDetails` of the `IntegrationError`.

After a failure that sent nothing, the same key may be used again. A host ends a call after its own limit, in AppPort Services **2 minutes**. A large file on a slow line takes longer: then the outcome is unknown, the upload goes on, and `status` says how it ended.

### Permissions

None of these comes with another. `imessage.send` lets a client answer in a group whose id it has; it does not let it see who is in it, find others, or change one.

| Permission | Lets a client |
|---|---|
| `imessage.read` | See the accounts and their state |
| `imessage.recipients.resolve` | Ask Apple whether someone has iMessage |
| `imessage.send` | Write to anyone, and into any conversation of the account by its id |
| `imessage.messages.reply`, `.react`, `.edit`, `.unsend` | Do that, and nothing else. Whoever may reply can write into any conversation of the account in which it knows of a message |
| `imessage.messages.delivery` | See who has a message that the account sent, by its id. That says nothing of reading |
| `imessage.messages.read.receipts` | See who read it, and whether the account read one |
| `imessage.messages.read.mark` | Tell people that the account has read what they wrote |
| `imessage.presence.typing` | See who types |
| `imessage.presence.typing.send` | Show people that the account types |
| `imessage.receive` | Get the events: messages with their senders and participants, what is done to them, receipts, and what happens to groups |
| `imessage.conversations.read` | See which conversations there are. The id of one with a single person is that person's handle |
| `imessage.participants.read` | See who is in a conversation |
| `imessage.groups.create` | With `imessage.send`: put people into a new group |
| `imessage.groups.modify` | Add people to groups and remove them |
| `imessage.consume` | For the application's own consumer only: take events from the bridge for good |

AppPort Services passes `account` and `conversation` to the policy, so a grant can name one account (`input.account`) and one conversation of it (`input.conversation`): an agent that may write into one group and nowhere else, or a planner that may change that group and no other. It passes no lists, so a grant cannot be limited to certain recipients or participants.

## What is done to a message

```ts
const { interactions } = (await client.call("imessage.accounts.list", {})).items[0];   // { react: "available", reply: "available", … }
const target = { account: "support", conversation: "tel:+15551234567", message: "3746A8AD-…" };
await client.call("imessage.messages.react", { ...target, reaction: "love" }, { idempotencyKey: "thanks-41" });
await client.call("imessage.messages.reply", { ...target, text: "On its way." }, { idempotencyKey: "answer-41" });
// { id, account, conversation, message, at, status: "accepted" }
```

`message` is the id of a message, as the event that brought it or the call that sent it gave it. It is always asked for together with its conversation, and nothing is done if it is not in that one.

| | Which message | |
|---|---|---|
| Reply | Any that this account's device has seen in the last 30 days | A message of its own, which people see together with the one it answers. It goes to whoever is in the conversation now. The same limits for text and attachments as for sending |
| React | The same | `love`, `like`, `dislike`, `laugh`, `emphasize`, `question`; or `emoji` with one `emoji`, if everyone has a device that shows any. Otherwise it is refused, and no other is sent in its place. `remove: true` takes it away. Of a message with several parts (a text and a picture), the first is reacted to |
| Edit | One that this account sent over AppPort, of text alone, up to 15 minutes ago and at most five times | People see that it was edited, and can see what it said before |
| Unsend | One that this account sent over AppPort, of one part, up to 2 minutes ago | People see that a message was taken back. They may have read it |
| Delete | Not offered | Removing a message from one's own devices only is something else than taking it back. imsg has no function for it. Nothing here calls one the other |

The times are [Apple's](https://support.apple.com/guide/iphone/unsend-or-edit-messages-iphe67195653/ios). On a device with a system older than iOS 16, iPadOS 16.1 or macOS 13 an edit arrives as another message, and what is taken back stays. What the owner of the account sent from their own iPhone is told as `imessage.message.sent`, and cannot be edited or taken back from here.

**`accepted` means that Apple took it to deliver it.** Whether anyone's device shows it, Apple does not say, and no event claims it. If the outcome is not known, it is not done again by itself; a second one for the same message is refused with `BUSY` for as long as the first is on its way.

### What works now

| | Told by |
|---|---|
| **Not supported** by this version of the provider | The capability is not in the manifest, as for delete |
| **Not available**: what runs the account cannot do it, for example an older bridge | `interactions.<what>`: `unavailable`. A call is refused with `imessage.NOT_OFFERED` |
| **Not right now**: the account or its bridge is away | `interactions.<what>`: `disconnected`. A call is refused with `imessage.UNAVAILABLE`, which may be tried again |
| Works | `available` |

`<what>` is the last part of the permission: `react`, `reply`, `edit`, `unsend`, `delivery`, `read.receipts`, `read.mark`, `typing` or `typing.send`. `delivery` and `read.receipts` stay `available` while Apple is away, because what was heard is kept here.

The bridge says what it can do each time it is connected to, so this follows it while everything runs. Sending, receiving, conversations and attachments do not depend on any of them, nor does one of them on another. None of them needs a Mac's Messages, a helper inside it, or System Integrity Protection switched off: [why not](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IMESSAGE.md#reactions-replies-edits-and-taking-back).

### When it cannot be done

| `imessage.` | |
|---|---|
| `UNKNOWN_MESSAGE` | This account's device has seen no such message in this conversation, or not in the last 30 days. Messages from before this version was running are not known either |
| `MESSAGE_UNSENT` | It was taken back |
| `NOT_OWN_MESSAGE` | To edit or take back: someone else sent it, or the owner from another device |
| `UNSUPPORTED_MESSAGE` | To edit: it is more than a text. To take back: it has several parts, and only the first would go |
| `TOO_LATE`, `EDITED_TOO_OFTEN` | Apple's limits |
| `REACTION_NOT_SUPPORTED` | Not everyone in `recipients` has a device that shows any emoji |
| `BUSY` | Something else is being done to it |

## Who has it, who read it, who types

```ts
const { sending, participants } = await client.call("imessage.messages.delivery", { account: "support", message: sent.id });
// sending: { status: "accepted", at, source: "apple" }
// participants: [{ participant: "tel:+15551234567", addressed: true, state: "delivered", at, observedAt },
//                { participant: "mailto:ann@example.com", addressed: true, state: "unknown" }]
```

| | What it says, and by whose word |
|---|---|
| `sending.status` | Between the account and Apple: `sending`, `unconfirmed` (handed over, no answer), `accepted`, `rejected`. `source` is `apple`, or `device`: Apple's answer was lost, and someone's device has the message all the same |
| `participants[].state` in `delivery` | `delivered`: a device of theirs has it. `failed`: one said that it could not take it, with a `code`, and none that it has it. `unknown`: none has said anything |
| `participants[].state` in `read.receipts` | `read`, or `unknown`. **Not "unread"**: people decide in Messages whether they send read receipts, and nothing tells who does |
| `own` in `read.receipts`, for a message from someone else | Whether the account read it: `here`, over AppPort, or on another device that says so. What was read in Messages on an iPhone or a Mac is not told to this device |
| `at`, `observedAt` | Apple's time of it, left out if there is none; and when it was heard here |

- **There is no answer for a group.** Each person has their own, and one person's says nothing of the others.
- **A person is an address.** If someone was written to at a number and their device answers from an email address, the number stays `unknown` and the address is there with `addressed: false`. Nothing says that they are one person.
- **Each of the two says only its own.** Someone who read a message and of whom no delivery was heard is `unknown` in `delivery`.
- **Nothing is sent again** because something is `unknown`, and asking tells nobody anything.
- `delivery` is for what the account sent over AppPort, also for a reaction or an edit by its `id`. Both know a message for 30 days.

The same comes as events, once for each person: `imessage.message.delivered` and `imessage.message.read`. An event can come before the call that sent the message has answered.

### Typing

```ts
let { typing, cursor } = await client.call("imessage.presence.typing", { account: "support" });          // who types now
const page = await client.call("imessage.presence.typing", { account: "support", cursor, waitMs: 20_000 }); // and what changes
// page.events: [{ type: "presence.typing.started", data: { conversation, participant, expiresAt }, … }]
```

It is so now, or not at all. Nothing of it is written down, waits for an application that is away, or is told later.

| Someone stops, with `reason` | |
|---|---|
| `stopped` | Their device said so |
| `expired` | Nothing more was heard for `typingSeconds` (5 to 600, default 60) after the last start. What Apple's devices do about that is not known, so the time is a choice: set it in the provider's configuration |
| `disconnected` | The account lost its connection, or its bridge. Nobody knows, so nobody is said to type. After it is back, only what is new counts |

`observing: false` means that nothing would be heard now, so an empty list says nothing. Starts and stops are ordered by Apple's time, and repeats are left out. A message from someone does not end their typing here, because Apple does not say that it does; an application may well hide its indicator then.

To subscribe instead, declare `imessagePresenceEvents` and run `publishImessagePresence` for each account. They need `imessage.presence.typing`, not `imessage.receive`, and are never among the events of `imessage.events.read`. **If the application has an event log, give it `withoutPresence(log)`**: AppPort writes every event of an application there, and these are not to be read afterwards.

```ts
createApplication({ events: [...imessageEvents, ...imessagePresenceEvents], eventLog: withoutPresence(log), /* … */ });
void publishImessagePresence({ account: "support", read: (input) => call("imessage.presence.typing", input), emit: (e) => application.emit(e), signal });
```

### Saying it for the account

| | |
|---|---|
| `imessage.messages.read.mark` | Tells the sender of one message, and the account's other devices, that it was read. `status: "dispatched"`: it went out. Nobody says more than that. What the owner has set in Messages about read receipts is not known here, and not looked at: **asking for it is the decision** |
| `imessage.presence.typing.start`, `.stop` | Shows everyone in the conversation that the account types, or has stopped. `accepted`: Apple took it. `dispatched`: Apple did not answer in 5 seconds. **Whoever starts has to stop.** Sending a message does not do it, nor does this provider by itself |

Neither ever happens because of something else: not by receiving a message, taking an event, or looking who read what. Neither is tried again; an unknown outcome stays one, because nobody can say afterwards. `OWN_MESSAGE`: the account wrote that message. `SUPERSEDED`: another call about typing in this conversation came while this one was on its way, and the later one counts.

## Conversations

**This is not a directory of the account.** Apple offers none, and imsg has none. A conversation is known from the first message or change that reaches this device, or that it sends. What was there before, and has been silent since `since`, is not in the list; `coverage: "observed"` says so. One is forgotten when nothing was heard of it for a year.

```json
{ "id": "group:8F0E…", "kind": "group", "name": "Trip", "participantCount": 3, "member": true, "photo": false, "firstSeenAt": "…", "lastMessageAt": "…", "details": { "groupId": "8F0E…", "version": 4 } }
```

| | |
|---|---|
| `id`, with one person | Their handle, `tel:+15551234567` or `mailto:ann@example.com`. The same that `to` takes |
| `id`, of a group | `group:` and Apple's own id of it, which every device in the group has. It stays when people come and go or the name changes. A group of which one other person is left is still a group. When Apple's notification names no id, the bridge gives the one that an answer to these people carries |
| `participants` | Everyone but the account, as `{ handle, address, kind }`. `kind` is `phone`, `email`, or `other` for what is neither, which is passed on as Apple gave it and cannot be written to by itself |
| The account | Is `account` everywhere, beside the conversation's id. Two accounts in one group have the same id for it and each its own view |

One handle is one participant. Someone who writes from a number and from an address is two, and nothing here says that they are one person, because Apple does not say it.

An application that needs more, such as a history or all conversations ever, keeps its own record from the events. Nothing here is needed for that.

## Groups

| | Works when | |
|---|---|---|
| Create | At least two others, all with iMessage; 32 people at most | The first message makes the group. It is a new one even if the same people have one. `imessage.messages.send` to several people instead goes into the group they already have |
| Add | Three or more are in it, the account included; nobody of them is in it yet | Nothing of what was said before is sent to them |
| Remove | Four or more are in it | |
| Leave, rename, give a picture | Not offered. What others do of it is told by events | |

Add and remove follow [what Apple says of its own devices](https://support.apple.com/en-us/108303). Someone without iMessage cannot be in such a group: Apple makes a new SMS, MMS or RCS group then, and this does not.

```ts
await client.call("imessage.groups.participants.add", { account: "support", conversation: "group:8F0E…", participants: ["ann@example.com"] }, { idempotencyKey: "trip-ann" });
// { id, account, conversation: { …, participants: [now] }, added: ["mailto:ann@example.com"], removed: [], at, status: "accepted" }
```

- **`accepted` means that Apple took the change to deliver it.** There is no more: a change brings no receipt from the devices. A change that Apple did not answer has an unknown outcome, is not claimed as made, and is not made again by itself. If the answer comes later, `imessage.conversation.members.changed` says so.
- One change of a group at a time; a second is refused with `BUSY`. So is one that somebody else was faster than.
- A change that others make counts if it comes from someone who is in the group, and is not older than what is known. Any other is reported as `imessage.message.unsupported` with `what: "group"`, and changes nothing. That is this implementation's rule. How strict Apple's own devices are is not documented.

## Events

`publishImessageEvents` moves the provider's events into the application's own, and confirms each only after it was kept. It is for accounts of no tenant, because everyone with `imessage.receive` sees an application's events. For an account of one tenant, read `imessage.events.read` as a service of that tenant and store what it returns before passing the cursor back.

```ts
import { imessageEvents, publishImessageEvents } from "@appport/imessage";

createApplication({ events: [...imessageEvents], eventLog, /* … */ });
void publishImessageEvents({ read: (input) => call("imessage.events.read", input), emit: (e) => application.emit(e), signal });
```

| Event (`imessage.receive`) | `payload.data` |
|---|---|
| `imessage.message.received` | `id, conversation, sender, recipients, at, text, subject?, replyTo?, effect?, link?` (`url, title?, summary?, siteName?`), `attachments[]` (`id?, name, mimeType?, size?`). `replyTo` is the id of the message it answers. `unsentAt?`: it was taken back before it was handed over, and what was taken back is not in it |
| `imessage.message.sent` | The same, for what the account's owner sent from another device |
| `imessage.message.delivered`, `imessage.message.read` | `message` (its id), `by`, `conversation?`. `read` also has `own`: the account's owner read what someone sent, and no recipient did |
| `imessage.message.reaction` | `id, message, sender, reaction, emoji?, added, conversation?, sentAt?, part?`. `added: false`: it was taken away. `reaction` can also be `sticker` |
| `imessage.message.edited` | `id, message, sender, text?, conversation?, sentAt?, part?`: what it says now. Without `text`, it says something else that cannot be read here |
| `imessage.message.unsent` | `id, message, sender, whole?, conversation?, sentAt?, part?`. What it said is not told |
| `imessage.message.unsupported` | `message, sender, what`: `reaction`, `edit` or `unsend` that [does not count](#what-is-done-to-messages) or cannot be read; or `group`, a [change that does not count](#groups) |
| `imessage.message.unreadable` | `message, sender`: it came, and could not be decrypted |
| `imessage.conversation.discovered` | Seen here for the first time: from a message, a change, or a message the account sent |
| `imessage.conversation.updated` | `changed` (`name`, `photo`), `previousName?` |
| `imessage.conversation.members.changed` | `added`, `removed`: handles, the account's own among them if it was added or removed |
| `imessage.participant.discovered` | `participant`: someone not seen in any of the account's conversations before |
| `imessage.attachment.received` * | The attachment, below, with `status: "stored"` and its `file` |
| `imessage.presence.typing.started`, `.stopped` ** | `conversation, participant`, and `expiresAt` or `reason`. With `imessage.presence.typing`, [and not kept](#typing) |
| `imessage.attachment.failed` * | The same with `status: "failed"` and `failure: { reason, retryable }` |

\* Declare `imessageAttachmentEvents` too. \*\* Declare `imessagePresenceEvents` too, and see [Typing](#typing).

The four about conversations also have `conversation` as it is after the event, `member` (is the account in it), `source`, `by` (whose message or change it was) and `details` with Apple's group id. `source` is `message`, `change` (someone changed the group) or `request` (this account did, over AppPort). A group that the account began is `discovered` with the source `request`. For any other, nobody can tell a new group from an old one that is new here.

A message does not wait for them, and comes before them. They come once for each change, like all events, also when the bridge was away while it happened.

### What is done to messages

`message` is the id of the message it is about, the same that the message came with, and `id` is of the reaction, edit or taking back itself. The payload's `at` says when it was done and `sentAt` when the message was sent. `conversation` and `sentAt` are left out if the message is not known here, `part` if it has only one; `part` is `text` or the id of an attachment.

- **None of them is a new message**, and none is made up: what this account does itself is answered by the call, not told as an event. What its owner does on another device is told, with the account as the `sender`.
- **They can arrive before their message**, as anything can that Apple delivers. Keep them by `message`, and use the edit with the latest `at`.
- **What was taken back is not handed over any more**: neither text nor attachments, whether it was still with the bridge or the provider, or had not come yet. If it has not been confirmed as stored, the message is told again under its own id, without it. **What your application has already stored, it has to remove itself**, when `imessage.message.unsent` comes, and the files that came with it.
- An edit or taking back counts only from the sender of the message, and a reaction only from someone in its conversation. This is this implementation's rule; how strict Apple's devices are is not documented.
- After an interruption everything comes that Apple has kept, once each, under the same ids. What Apple did not keep cannot be asked for: there is no history to compare with.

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

Sending effects; message history. imsg implements the first; it is not offered until it has been carried through this path and tested. Looked at for delivery, read receipts and typing, and left out because imsg has no code for it ([what it has](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IMESSAGE.md#delivery-read-receipts-and-typing)):

- **Switching read receipts on or off**, for the account or for a conversation, and seeing how they are set.
- **Marking a whole conversation read.** `read.mark` is for one message.
- **What the owner has read in Messages** on their iPhone or Mac.
- **One answer for a whole group.** It would be made up.
- That an audio message was played, or something that expires was saved. imsg reads and sends these; they were not asked for.

Looked at for what is done to messages, and left out:

- **Deleting a message** from the account's own devices, for a while or for good. imsg's documentation names Apple's command for it, and its code has nothing for it. So nothing here can delete, and no failure to take a message back turns into a deletion.
- **Reacting to a certain part of a message, and stickers.** imsg can send both; the first would need an application to know Apple's numbering of the parts. Received stickers are told as such, without the picture.
- **Taking back one part of several.** imsg takes back the first only.
- **Editing a text beside an attachment.** What Apple's devices then do with the attachment could not be tested.

For conversations and groups:

- **All conversations of the account, or their history.** Apple gives a device neither. Messages in iCloud has them, encrypted with keys that this device does not have.
- **Which handles are one person**, and events when that or someone's name or picture changes. imsg does not read what Apple's devices say of it, and nothing in it could be tested.
- **Naming a group or giving it a picture, and leaving one.** imsg can send the first two. They were not asked for.

And for rich content:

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

which needs [the bridge's test programs](https://github.com/rkendel1/appport-services/tree/main/bridges/imessage#tests) and, for the host with attachments, `npm ci && npm run build` at the root of the repository. With a real account and a person who answers: [`live.mjs`](examples/host/live.mjs), then [`live-files.mjs`](examples/host/live-files.mjs) for attachments and, with three people, [`live-conversations.mjs`](examples/host/live-conversations.mjs) for groups. [`live-interactions.mjs`](examples/host/live-interactions.mjs) does it for reactions, replies, edits and taking back, and [`live-presence.mjs`](examples/host/live-presence.mjs), with two people, for delivery, read receipts and typing. What it costs: [`measure.mjs`](examples/host/measure.mjs).

Apache-2.0. The bridge is not.
