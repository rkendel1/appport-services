# iMessage

Provider: `providers/imessage` (`@appport/imessage`, 0.1.0, unreleased). Companion process: `bridges/imessage`.

**State: text, attachments, conversations, groups, reactions, replies, edits and taking back, delivery, read receipts and typing are complete against a local stand-in for Apple's servers. Never run against Apple**, neither the first version nor anything since. See [Evidence](#evidence).

> **Not ready for release.** One gate is open, and no number of local tests closes it: [the runs against Apple](#before-a-release).

## Architecture

```
application or agent ── AppPort ──► AppPort host ── @appport/imessage ── local socket ──► bridge ── one connection ──► Apple
   manifest, permissions,            authorization, tenants,              JSON lines,      durable inbox, sending,
   capabilities, events              records, event log                   versioned        encryption (imsg)
```

| | Owns | Knows nothing of |
|---|---|---|
| `@appport/imessage` (TypeScript, Apache-2.0) | Capabilities, schemas, permissions, tenants, event names and ids, what each failure means, which files are taken and sent | Apple's protocol, keys, the bridge's files |
| Bridge (Rust, [imsg's license](../../bridges/imessage/LICENSING.md)) | The connection, acknowledgments, encryption, moving content to and from Apple, what has not been taken yet | AppPort, permissions, tenants, event names |

- **A hosted provider.** The operator configures the accounts and the host starts it once, like `@appport/physical`. Nothing was added to AppPort, AuthBoundry or AppBoundry. For attachments AppPort Services has `providerFiles`, which lets any provider use the files it already keeps.
- **A separate process**, because Apple allows an account's push identity one connection, which must outlive any request; because the only open implementation is in Rust; and because its license differs.
- **The provider stores nothing.** An event is the bridge's until the application says that it has it. A file is the bridge's until the application's storage has it. The bridge keeps of a conversation what Apple's protocol needs to write to it.

Considered and left: starting `imsg` for each call (second connection, lost messages; shown in [the bridge's README](../../bridges/imessage/README.md#why-not-imsg-listen-and-imsg-send)); a fork of imsg (its public API is enough); rewriting the protocol in TypeScript (more code to maintain for the same protocol); Messages.app by AppleScript (a signed-in Mac for every account).

## Attachments

```
Apple's store ──► bridge: fetch, check the sender's signature ──► bridge.files/ ──► provider: check again, type, limits ──► FileService ──► event with the reference
application ──► FileService ──► provider: read as the sender, check ──► bridge.files/ ──► bridge: seal, upload ──► Apple's store, and then the message
```

| | |
|---|---|
| Where files live | In AppPort Services' `FileService`, with the store, quota and placement that the application has. No second storage was made. Events and messages carry a `BlobRef` (AppPort's own type), never bytes |
| Between bridge and provider | Files in one directory, 0700, beside the socket. Only names are in the protocol |
| Integrity | The sender's signature, checked by the bridge; SHA-256, checked by the provider on what it reads; the store's own checksum; the `digest` in the event. A file to be sent must have the size and digest that its reference says |
| Who may read one | A file that arrived has the owner `imessage:<account>` and the account's tenant. A file to be sent is read with the rights of whoever sends it, so nobody can send what they could not read. AuthBoundry decides both |
| Types and sizes | `maxBytes` and `types`, before and after fetching. The beginning of the file is compared with its type for PNG, JPEG, GIF, WebP, HEIC, MP4, QuickTime, M4A, CAF and PDF. That is not a virus scan |
| Interrupted | Every step is written down where it can be found again: the attachment and how far it is by the bridge, the parts by `FileService`. After a kill of either process it goes on and ends in one file and one event |
| A message sent twice | Not by a repeated call: the key names the message, and it goes out once, after all its files are with Apple |

### How long things stay

| | Until |
|---|---|
| The message and its events | As in any host: the event log's own rule |
| A stored file | `keepDays` of `providerFiles`, by `files.sweep(tenant)`, which the host calls from a schedule. Without `keepDays`: until someone deletes it |
| An upload that was never finished | 24 hours, by the same `sweep` |
| Files between bridge and provider | Until the provider has stored them or the bridge has sent them; 2 days if nobody comes |
| What the bridge knows of an attachment, with its key | 30 days. Then `imessage.attachments.get` knows it no longer; the file is not affected |

### What it costs

`measure.mjs`, on 4 cores, with both ends, the courier and the content store on the same machine. So these show what the software takes, not how fast Apple is.

| Bridge | |
|---|---|
| Memory | 7 MiB idle, 19 MiB while moving 100 MiB, 22 MiB with three at once |
| 100 MiB out, in | 55 and 107 MiB/s, 1.2 and 0.5 seconds of processor time |
| Disk while fetching | Twice the file, for a moment |
| A text that arrives during six downloads of 40 MiB | 199 ms (median) and 234 ms (worst) from one client to the other. Without them 184 and 297 |

| Host, all of AppPort Services in it | Default store (FeltDB) | S3, played on this machine |
|---|---|---|
| Memory, idle | 100 MiB | 101 MiB |
| 100 MiB in: highest memory, speed | **1,139 MiB**, 13 MiB/s | 171 MiB, 52 MiB/s |
| 50 MiB out: highest memory, speed | **1,639 MiB**, 19 MiB/s | 298 MiB, 43 MiB/s |
| Disk for each byte stored | 4 to 5 | none on the host |
| After storing 200 MiB, and after a restart | **970 MiB, all the time** | not measured |

**Use an [object store](../files.md) (`S3ObjectStore`: S3, R2, MinIO) for anything but a trial.** The default store has everything it keeps in memory, so a host with it needs memory for every attachment it ever stored and has not swept. A file to be sent is read into memory whole with either. Two files in and two messages out move at a time for each account: with large files, set `maxBytes` to what the host can hold.

## Conversations and groups

How they look to an application is in [the provider's README](../../providers/imessage/README.md#conversations). What they rest on:

| | imsg, at the pinned commit | Apple | Here |
|---|---|---|---|
| All conversations of an account | No | Only in Messages in iCloud, encrypted for the owner's devices | **Not offered.** The list has what this device has seen, and says so |
| A conversation's id | On every group message, change and photo (`gid`) | The same on every device, says imsg | Passed on as it is |
| Who is in a group | On every message and change | Told as it happens, and nowhere to be asked | Followed, and kept by the bridge |
| Whether someone has iMessage | Yes, by number or address | Yes | `imessage.recipients.resolve` |
| Which handles are one person | An undocumented field, unused | Not told | **Not offered** |
| Beginning a group | No function: a message with a new id | A group begins with its first message | `imessage.groups.create` sends that message |
| Adding and removing people | `change_group`, tested upstream only for its encoding | [From three, and from four people](https://support.apple.com/en-us/108303), all with Apple devices | `imessage.groups.participants.add` and `.remove`, with those rules checked first |
| That a change was followed by each device | Asks for no receipts | Not known to tell | **Not claimed.** `accepted` is Apple's word for having taken it, assumed to come for a change as it does for a message |
| Name, picture | Read and sent | Yes | Told by events; setting them is not offered |
| Changes that others make | Read | Sent to everyone in the group | Events, once each, also after the bridge was away |

Three things that sound alike are kept apart. **Discovery** is what this device has seen. **Resolving** asks Apple about an address and says nothing about conversations. **Membership** is what the last change or message from someone in the group said.

An application that wants its own directory, in FeltDB or elsewhere, builds it from the events. Nothing in AppPort has to be asked for it, and the bridge's record is not one: it has no messages, and forgets.

## Reactions, replies, edits and taking back

How they look to an application is in [the provider's README](../../providers/imessage/README.md#what-is-done-to-a-message). What they rest on:

| | imsg, at the pinned commit `0237ff1` | Apple says | Here |
|---|---|---|---|
| Reaction | `send_reaction`: the six, any emoji, stickers. Apple's lookup says of a device whether it shows any emoji | | The six; an emoji where every person has such a device. Stickers are only received |
| Reply | The parent's id in the message (`tg`), also with attachments | | Yes |
| Edit | `send_edit_plain` | [15 minutes, five times](https://support.apple.com/guide/iphone/unsend-or-edit-messages-iphe67195653/ios) | Text messages sent from here, with those limits checked first |
| Taking back | `retract`: the first part | [2 minutes](https://support.apple.com/guide/iphone/unsend-or-edit-messages-iphe67195653/ios) | Messages of one part sent from here, with that limit checked first |
| Deleting from one's own devices | A command in a table of its documentation (`119`), and no code | | **Not offered** |
| What comes back | Apple's answer that it took it; for a reaction also a receipt of the device | | `accepted`. That a device shows it is **not claimed** |
| Tested upstream | Only that each is encoded as expected | | See [Evidence](#evidence) |

imsg checks none of the limits and not whose a message is. The bridge does, from what it has written down of each message, without its text.

## Delivery, read receipts and typing

How they look to an application is in [the provider's README](../../providers/imessage/README.md#who-has-it-who-read-it-who-types). What they rest on was traced from Apple's command through imsg at the pinned commit (`0.1.1`, `0237ff11eda6a3beee769108c93f91bb7b6a79e1`), the bridge and the provider to an application. How far each is proven, by class:

1. in imsg's code, and exercised here by a test that runs that code
2. in imsg's code, tested upstream only for its encoding
3. in the bridge, not verified against what Apple does
4. not in imsg's code
5. unknown

**What Apple does was checked for none of it, so everything that is offered here is in class 3 as well.** Classes 1 and 2 say what imsg has, and that it works with itself.

| | imsg, by file | Class | Here |
|---|---|---|---|
| Apple took a message (`c=255`) | `ReceivedEvent::SendConfirm`, `messages.rs` 3048 | 1 | `sending` of `imessage.messages.delivery`; `accepted` |
| A message is on a person's device (`c=101`) | Read: `Delivered`, 2989. Asked for with every message (`D`). No upstream test | 1 | `participants[].state`, `imessage.message.delivered` |
| Someone read it (`c=102`) | Read: `Read`, 2994. Upstream, only its storing is tested, with an event made by hand | 1 | `imessage.messages.read.receipts`, `imessage.message.read` |
| Who, and when | The address (`sP`) and Apple's time (`e`) of the notification. No conversation is in it | 1 | Passed on; the conversation is the one that the message was in |
| A device could not take it (`c=120`) | Read: `Error`, 3009. Its comment says that the peer reports it, its documentation that the server does. Nothing in imsg makes one | 3 | `failed`, only if the notification names whose device it was. **Its meaning is untested** |
| Delivered to, or read by, everyone in a group | Nothing | 4 | **Not claimed.** One answer for each person, and none for all |
| The owner read it, on another device that runs imsg | The same `c=102`, which imsg also sends to the account's own devices | 1 | `own` |
| The owner read it in Messages | Command `111` is in a table of its documentation, and not in its code | 4 | **Not claimed** |
| Saying that a message was read | `send_receipt_with_self_sync(102, …)`, 2517. No upstream test | 1 | `imessage.messages.read.mark`, for one message |
| Marking a whole conversation read | Nothing | 4 | **Not offered** |
| Switching read receipts on or off, for the account or a conversation | Nothing. `supports-keep-receipts` is only declared at registration (`ids.rs` 1517) | 4 | **Not offered.** Nor does the bridge know how Messages is set |
| Someone types, or stops, with one person or in a group | Read: `Typing`, 3112. `TypingPayload`: whether they type, who is in the conversation, the group's id | 2, and 1 here | `imessage.presence.typing` |
| Saying that the account types, or stops | `send_typing`, 2613; the encoding is tested in `message_ops.rs` 1521 | 2, and 1 here | `imessage.presence.typing.start` and `.stop` |
| A number to put starts and stops in order | Nothing. A notification has an id and a time | 4 | Ordered by Apple's time |
| When a start is over without a stop | Nothing | 4 | After `typingSeconds`, by default 60. **That is this provider's choice, not Apple's rule** |
| Whether what is said of typing reaches someone who is away, later | Pushes are sent without a time after which they are void (`apns.rs` 2892) | 5 | What is older than `typingSeconds` when it comes is dropped |
| Whether Apple answers a receipt | Not said | 5 | Not waited for. Its answer would name the message, not the receipt, so it could not be told from another |
| Which devices show typing | `supports_typing` is read at lookup (`messages.rs` 3529), and decides nothing | 5 | Not checked |

- **Receipts are kept, typing is not.** For each message the bridge writes down who said what and when, without the text, for 30 days: it needs that to tell a repeat from news, and it is the only answer to "what became of it". Typing is written to no file and no event log. It is told to a client that is there and asked for it, and never blocks receiving.
- **Nothing follows from silence.** People switch read receipts off, a phone is off, a receipt is lost: all of it looks the same. So nothing is sent again because of it, and `unknown` is the word for it.
- **Nothing is said by accident.** Receiving, reading an event, or asking who read a message tells nobody anything. A read receipt and a typing indicator go out only by their own capability, which has its own permission, and never twice for one call.
- **Receipts are not encrypted**, unlike messages and typing. Whose one is rests on the address that Apple gives with it. An address to which the message was not sent is told as `addressed: false`.
- imsg's `c=103` and `c=104` (an audio message was played, something that expires was saved) are not carried: they were not asked for.
- The Swift program with the same name was not used as evidence for any of this. An independent implementation of the protocol could not be consulted, so this is what imsg says of Apple, and no more.

### There are two programs called imsg

This integration uses [**ehmo/imsg**](https://github.com/ehmo/imsg), a Rust library that speaks Apple's protocol itself. [**openclaw/imsg**](https://github.com/openclaw/imsg) (looked at in version 0.22.3) is another program with the same name: it works the Messages app of a Mac that is signed in. What needs what is different:

| | ehmo/imsg, used here | openclaw/imsg |
|---|---|---|
| The six reactions | Nothing more than sending does | The Messages app, by automation |
| Emoji reactions, replies, edits, taking back | Nothing more than sending does | Its advanced mode: a helper put into the Messages app |
| Deleting | No | The same helper. It moves a message to Recently Deleted |
| Events of edits and taking back | From Apple's connection | From the Mac's database of messages |
| What an operator accepts | [Registering a device](#what-an-operator-needs) that Apple did not make | For the advanced mode: System Integrity Protection off, library validation off, and on macOS 26 Apple may refuse it all the same ([its guide](https://github.com/openclaw/imsg/blob/main/docs/advanced-imcore.md), which advises most readers against it) |

So **nothing here needs that helper, or has a mode for it**. What the four actions need is in the bridge, and it says so when it is connected to. If the bridge were ever replaced by one that can do less, or by one whose helper has gone, it would name fewer of them in `acts`, and the provider would refuse those and go on with the rest. That is tested with a bridge that names none.

### When something was missed

| | |
|---|---|
| The bridge was away | Apple keeps what it has not acknowledged, and sends it when the bridge is back. How long, Apple does not say |
| The same comes again | Known by its key, in the bridge, and by its id, in the application |
| The provider or the application was away | The bridge offers everything again until it is taken, under the same ids |
| An edit or a reaction comes before its message | It is told with the message's id. An application that keeps them by that id is right at the end |
| A receipt comes before its message, or twice | It is kept by the message's id, and told once |
| Someone began or stopped typing | It has passed. Nobody is said to type who was not heard of since |
| Too many events | None are dropped: they wait on the bridge's disk |
| Something never came | Nobody can say so. Apple gives a device no history, and imsg reads none, so there is nothing to compare with. **This is weaker than what a Mac's own database could tell** |

## What an operator needs

From imsg's guide ([docs/13](https://github.com/ehmo/imsg/blob/main/docs/13-setup-and-baa-helper-guide.md), [docs/07](https://github.com/ehmo/imsg/blob/main/docs/07-apns-courier-transport.md)); we have not carried it out.

| | |
|---|---|
| A spare Apple ID, with permission to use it for this | First activated in Messages on a real Apple device. Not anyone's personal account: Apple can block it |
| Something that signs the registration, about every 90 days | A jailbroken iPhone or iPad, or an Apple Silicon or T2 Mac with SIP and AMFI switched off while it signs. A stock Mac cannot |
| An Apple push certificate with its private key | Exported from an Apple device that no longer uses it. Two users of one certificate lose messages |
| A machine for the bridge | Linux or macOS, always on, correct clock, outbound TCP 443 and 5223. For signing in and registering, a home connection rather than a data center |

**Switching off SIP and AMFI removes the protection of that Mac.** Use one with nothing else on it.

### Setting up an account

1. As the bridge's own user, with one state directory per account:

   ```bash
   IMSG_STATE_DIR=/var/lib/imessage/support imsg setup
   ```

   It asks for the Apple ID's password (hidden) and the 2FA code itself. Do not put the password in `APPLE_ID_PASSWORD` or on a command line. Run imsg at the commit in `bridges/imessage/Cargo.toml`.

2. Start the bridge ([how](../../bridges/imessage/README.md#build-and-run)). Only its own user can open its socket, so the AppPort host runs as that user. To keep the account's keys out of the host's reach, run the two in containers with the same user id and share only a directory for the socket (`--socket`), where the files that change hands are too.
3. Name the account in the provider's configuration ([how](../../providers/imessage/README.md#configure)).
4. Run [`live.mjs`](../../providers/imessage/examples/host/live.mjs) with someone who has agreed to answer, then [`live-files.mjs`](../../providers/imessage/examples/host/live-files.mjs), [`live-interactions.mjs`](../../providers/imessage/examples/host/live-interactions.mjs), [`live-presence.mjs`](../../providers/imessage/examples/host/live-presence.mjs) with two, and [`live-conversations.mjs`](../../providers/imessage/examples/host/live-conversations.mjs) with three people who have agreed.
5. For attachments, call `services.files.sweep(tenant)` from a schedule ([`files-host.mjs`](../../providers/imessage/examples/host/files-host.mjs) does it every hour).

## Operations

| | |
|---|---|
| Health | `services.integrations.health()`: `degraded` with the account and the reason. `imessage.accounts.list` has `registrationExpiresAt` and `waitingEvents` |
| Renewal, before `registrationExpiresAt` or at `registration_needed` | Stop the bridge, `imsg register --force` with the same `IMSG_STATE_DIR` (imsg refuses to replace a valid certificate otherwise, because Apple counts registrations; a signer's bearer token goes in `IMSG_BAA_TOKEN`), start it. Never with the bridge running: it would be a second connection. What arrives meanwhile is Apple's to keep |
| A new account's conversations | None at first. They appear as people write, or are written to. An application that needs one at once can write `to` its people |
| A group that looks wrong | It follows by itself: the next message of someone in it, a minute or more after the last change, says who is there. Stopping the bridge and deleting `appport/conversations` forgets them all, and they are discovered anew |
| Backup | The whole state directory, with the bridge stopped, encrypted. It is the account's identity |
| Restoring a backup | An old ratchet state can repeat keys, and messages since then may be unreadable. Prefer registering again |
| A lost or exposed state directory | Remove the device from the Apple ID, change its password, set it up again |
| Moving to another machine | Stop, move the directory, start. Never two copies at once |
| Taking an account away | Remove it from the configuration, stop the bridge, remove the device from the Apple ID, delete the directory |

## Security

| Requirement | How it is met |
|---|---|
| No credentials in Git, logs, arguments | The password and code are typed into `imsg setup`. The provider has no credential. No log and no record of a call has text or recipients (tested); nor do they have keys |
| File permissions | The bridge's own directory is 0700, its files and socket 0600 (tested). `chmod 700` the state directory |
| No sharing between accounts or tenants | One process, directory and lock per account. An account of one tenant does not exist for another, and only that tenant can read or release its events (tested) |
| Authorization before sending | `imessage.send`, separate from reading and receiving; under Services, AuthBoundry decides each call and can grant one account and not another |
| Groups | Seeing conversations, seeing who is in them, beginning a group and changing one are four permissions, and none comes with `imessage.send` (tested). Under Services each is granted for one account, and reading, writing into or changing one for one conversation |
| Doing something to a message | Four permissions, one for each, and none comes with `imessage.send` or with another (tested). Under Services each can be granted for one account and one conversation |
| What others learn of the account | That a message was read and that someone types are said only when a client asks for exactly that. Each has a permission of its own; seeing who has a message, who read it, and who types are three more. None comes with another, or with `imessage.send` (tested) |
| Whose message it is | Only what this bridge sent itself can be edited or taken back, and it is looked up in its own record, not asked of the caller (tested). What others do counts only from the sender of the message, or for a reaction from someone in the conversation (tested) |
| What a sender takes back | Is taken out of what still waits here, with its attachments and their keys (tested). What an application has stored already is its own to remove |
| Changes of a group by strangers | Count only from someone who is in it (tested). Its id is known only to those who are or were in it |
| Consent | Sign-in and registration happen only in `imsg setup`, by a person. No capability starts them |
| Received files | Fetched only from Apple's hosts over TLS. The sender's name for one is never a path, and it is not in any log. The key that opens it stays with the bridge. Serve them as downloads, not as pages of your site |
| Received content | Data from strangers, the names they give to groups included. An agent that reads messages and may also send them can be told by a message to send one. Give both to the same agent only behind an approval |

Received messages lie readable in `inbox/*.json` until they are taken, and in the host's event log for as long as it keeps them. Files lie readable in `bridge.files` while they change hands. `attachments/*.json` has the keys of the last 30 days' attachments. The state directory lets whoever has it act as the account. Use an encrypted disk.

## Limits

- **Apple.** No API, no approval, no support. It can change the protocol or block the account at any time. Bulk or unsolicited messages will get it blocked, and are illegal in many places.
- **One connection per account**, so one bridge, on one machine. No failover.
- **Conversations are what this device has seen**, not what the account has. The iMessage limits of groups are Apple's, and the largest group here is 32 people.
- **What is done to a message counts for 30 days**, and only if this device has seen the message. Editing and taking back are for messages sent from here.
- **Read receipts are people's to send or not**, and nothing tells one who has switched them off from one who has not looked. Whether iPhones send them in groups at all is not known here.
- **Typing needs a host clock that is right**: it is compared with Apple's time.
- **Text, files, groups, what is done to messages, and what becomes of them**; [what is left out](../../providers/imessage/README.md#not-in-this-version).
- **A send has 2 minutes** in AppPort Services, because core ends every call then. A larger file on a slower line ends as an unknown outcome, goes on by itself, and is found with `imessage.messages.status`. A host of your own can allow more (`maxTimeoutMs`).
- **An upload starts again after a restart**; a download goes on. Nothing was sent yet, so nothing is sent twice.
- **Phone numbers as the account's own address** need a SIM that answers Apple's silent SMS. imsg has not verified that. Email addresses do not need it. Writing *to* numbers does not either.
- **Unknown until someone runs it against Apple:** how long Apple keeps messages for a stopped bridge, how soon it repeats an unacknowledged one, how it limits sending, how long a connection lasts, how large a file it takes, how long it keeps one, how a device shows what the bridge sends, whether iPhones follow a change of a group that comes from here, whether Apple confirms such a change, a reaction, an edit or taking back like a message, how devices show those, whether it enforces its limits of time, whether it delivers receipts and typing that this bridge sends and iPhones show them, how often an iPhone says that someone types and whether it says that they stopped, what a failure (`120`) means, and whether it keeps to the count of changes that imsg describes.

## Evidence

| Claim | Local courier, real bridge and encryption | Apple |
|---|---|---|
| Startup, one persistent connection for sending and receiving | `bridge.test.mjs`, `slice.test.mjs` | **not run** |
| A message sent and received | same | **not run** |
| On disk before it is acknowledged | `bridge.test.mjs` | not observable from outside |
| No loss and no second event id through kills at any moment | 60 messages a run: 25 to 32 kills of the bridge; 13 to 20 of bridge and host | **not run** |
| No message sent twice | `bridge.test.mjs`, `slice.test.mjs` | **not run** |
| AppPort events, to an application that knows only AppPort | `slice.test.mjs` (`consumer.mjs`) | **not run** |
| Through AppPort Services and its policy | `files.test.mjs`; `tests/imessage-*.test.ts` with a stand-in for the bridge | **not run** |
| Attachments sent and received: image, video, audio, document, several in one message | `attachments.test.mjs`, `files.test.mjs`. imsg opens what the bridge sends, and the bridge what imsg sends | **not run** |
| An attachment found, sent, received, fetched and described by an application that knows only AppPort | `files.test.mjs` (`files-consumer.mjs`) | **not run** |
| Attachments through kills of the bridge and the host during transfers | `files.test.mjs`: 16 files, 32 MB, 6 to 8 kills a run, each stored once and whole | **not run** |
| Uploads and downloads that break off, are refused, come back altered | `attachments.test.mjs`, by a store that does so on demand | **not run** |
| Messages arrive during transfers | `attachments.test.mjs`, `measure.mjs` | **not run** |
| Conversations of one person and of several, participants, numbers, addresses, what is neither | `conversations.test.mjs` (bridge and host), `conversations.test.ts` | **not run** |
| A group begun, people added and removed | `conversations.test.mjs`: other devices, running unmodified imsg, read it as meant | **not run; no iPhone has seen one** |
| Changes that others make: people, name, picture, the account itself | `conversations.test.mjs`, made by unmodified imsg | **not run** |
| No change lost, and none told twice under another name, through kills | `conversations.test.mjs`: 24 changes, 6 to 22 kills of the bridge a run | **not run** |
| Conversations found, read, written to and changed by an application that knows only AppPort | `conversations.test.mjs` (`conversations-consumer.mjs`) | **not run** |
| Each permission by itself, tenants, one account beside another | `conversations.test.ts`, `interactions.test.ts`, `tests/imessage-host.test.ts` | **not run** |
| Reactions, replies, edits and taking back, by this account | `interactions.test.mjs` (bridge and host): other devices, running unmodified imsg, read them as meant | **not run; no iPhone has shown one** |
| The same by others, before their message, after it, and while nothing of ours was running | `interactions.test.mjs`, made by unmodified imsg | **not run** |
| None missed, none told twice under another id, through kills and lost connections | `interactions.test.mjs` | **not run** |
| What was taken back is not handed over | `interactions.test.mjs`, `interactions.test.ts` | **not run** |
| Every refusal with its code and details, through Services | `tests/imessage-host.test.ts` | does not depend on Apple |
| All of it by an application that knows only AppPort, and that goes on where none of it is offered | `interactions.test.mjs` (`interactions-consumer.mjs`) | **not run** |
| Who has a message and who read it, each person by themselves, in any order, repeated, and through kills | `presence.test.mjs` (bridge and host): the receipts are made by unmodified imsg | **not run; no iPhone has sent one** |
| A failure that a device reports | `presence.test.mjs`, **made up by the courier** from the fields that imsg reads | **not run, and not known what it means** |
| Saying that a message was read, and that the account types | `presence.test.mjs`: unmodified imsg reads it as meant | **not run; no iPhone has shown it** |
| Who types, also beside three transfers (told after 28 to 45 ms on an idle machine); over by itself, by a stop, or with the connection | `presence.test.mjs`, `presence.test.ts` | **not run** |
| None of it said without being asked, none sent again | `presence.test.mjs`, `presence.test.ts` | does not depend on Apple |
| All of it by an application that knows only AppPort, and that goes on where some or none of it is offered | `presence.test.mjs` (`presence-consumer.mjs`) | **not run** |

### Before a release

**`@appport/imessage` is not to be published, or called working, before these have run against Apple and what they print is kept beside this page.** It is one gate for everything above, not something that each new part has passed because the one before it was merged.

| | People who take part | State |
|---|---|---|
| `live.mjs`: connection, a message each way, delivered, a stopped bridge | 1 | **outstanding since the first version** |
| `live-files.mjs`: attachments | 1 | **outstanding** |
| `live-interactions.mjs`: reactions, replies, edits, taking back | 1 | **outstanding** |
| `live-presence.mjs`: delivered and read, by one person and by two in a group; typing both ways, and how it ends; read said by this account | 2 | **outstanding** |
| `live-conversations.mjs`: groups | 3 | **outstanding** |

They need [what an operator needs](#what-an-operator-needs), and people who have agreed. They ask before anything is sent, change no setting of anyone's, and print one line per step, without content, names of files or handles. A step that fails is a result, and belongs beside this page too. Their own tests rehearse them against the local courier, and then the output says so: that is no evidence about Apple.

The local content store was written from imsg's documentation and code, like the bridge. If imsg is wrong about Apple's, both are. The same goes for how a reaction, a reply, an edit, taking back, a receipt or typing is written: imsg reads what imsg writes, and that has not been compared with an independent implementation or with what an iPhone sends.
