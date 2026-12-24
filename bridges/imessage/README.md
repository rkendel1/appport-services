# iMessage bridge

One process per iMessage account. It holds the account's one connection to Apple and offers a small JSON protocol on a local socket. [`@appport/imessage`](../../providers/imessage) is its only client; applications never see it. What the integration offers, how to set up an account and what it cannot do are in [IMESSAGE.md](../../docs/integrations/IMESSAGE.md).

It is written in Rust because the only open implementation of the protocol, [imsg](https://github.com/ehmo/imsg), is. It uses imsg's public API at one pinned commit, with no fork and no patch. Of the other crates it names, only `md-5` is not one that imsg builds on too. It is **not** under this repository's license: read [LICENSING.md](LICENSING.md).

## Why not `imsg listen` and `imsg send`

Shown by running unmodified imsg against the courier in `e2e/` (`src/bin/upstream.rs`; the test "loses nothing that arrives while it waits for a lookup, which imsg by itself does"):

| imsg 0.1.1 | The bridge |
|---|---|
| `send` beside `listen` opens a second connection with the same push identity, which Apple answers by dropping one or splitting messages between them | One connection for both |
| A notification is acknowledged before it is handled. One that arrives while a lookup is waiting for its answer, or whose sender cannot be looked up at that moment, is gone | Written to disk first, acknowledged second, read third. A sender who cannot be looked up is tried again |
| `listen` prints text for people | JSON, with everything it recognises |
| Its functions for sending and fetching attachments wait on the connection for Apple's permission, and acknowledge and drop every message that arrives meanwhile. The whole file is in memory | The permission is asked for like everything else, in the loop. The content moves on threads beside it, a mebibyte at a time |

## Build and run

Rust 1.89, `protoc` (`apt-get install protobuf-compiler`, `brew install protobuf`).

```bash
cargo build --release --locked
```

```bash
target/release/appport-imessage-bridge --state ~/.local/share/imsg
```

| Option | |
|---|---|
| `--state <dir>` | The directory `imsg setup` made. Required |
| `--socket <path>` | Default `<state>/appport/bridge.sock` |
| `--courier <host:port>` | Another courier than Apple's. For the tests |
| `--keepalive <seconds>` | Default 60 |

It reconnects by itself. On SIGTERM it takes nothing new, lets what is on its way finish for up to 10 seconds, and ends with 0. Otherwise it ends only when its disk fails or it cannot start (another bridge has the account, setup is unfinished), so run it under something that starts it again:

```ini
[Service]
ExecStart=/usr/local/bin/appport-imessage-bridge --state /var/lib/imessage/support
User=imessage
UMask=0077
Restart=always
RestartSec=5
```

## What it keeps

In `<state>/appport`, 0700, every file 0600. `bridge.files` is beside the socket, wherever that is:

| | |
|---|---|
| `inbox/<seq>.raw` | A notification as Apple sent it, still encrypted, until it has been read |
| `inbox/<seq>.json` | The event made of it, **readable**, until the provider takes it |
| `inbox/seen` | The keys of the last 10,000 notifications, to recognise a repeat |
| `sent/<GUID>.json` | To whom and with what outcome each message was sent, without its text, for 30 days |
| `conversations/<…>.json` | A conversation: Apple's id, **who is in it**, its name, how often it was changed, until nothing was heard of it for a year. No text |
| `conversations.json` | Since when that is kept, and whether a client was ever told of them |
| `messages/<GUID>.json` | Whose a message is, when it was sent, in which conversation, how many parts it has, which of them were taken back and how often it was edited, for 30 days. No text |
| `receipts/<GUID>.json` | Which address has said of a message that it has it, that it was read, or that it could not take it; Apple's time of that, and when it was heard; for 30 days. No text |
| `attachments/<id>.json` | Where an attachment is, **the key that opens it**, what is known of it, and the client's note, for 30 days |
| `bridge.files/` | Files changing hands, **readable**: one that arrived until the client releases it, one to be sent until it is with Apple. What nobody took goes after 2 days |
| `lock`, `bridge.sock` | One bridge per account; one client at a time |

The rest of `<state>` is imsg's: keys, certificates and ratchet state. The log has no text, recipient or key in it; it names the account once at startup.

## What it guarantees

1. **Kept before acknowledged.** The notification is written and synced before Apple hears of it. If it cannot be written the process ends and Apple still has it.
2. **At least once, recognisably.** An event is offered until it is taken, also after a restart, under the same key. The provider turns the key into the event's id, so an application records each once.
3. **A send is never repeated by itself.** The caller names the message's GUID, which is recorded before the message goes out. Asked again, it answers with what happened then. The one exception is Apple's own "that device has new keys" (5032): then it looks again and sends the same message, with the same GUID, once more.
4. **"Delivered" is told to the sender only after 1.**
5. **An attachment is written down before its message is told of**, and is offered until it is taken, like a message. A file appears under its name only when all of it is there and has the checksum that the sender signed.
6. **A message with attachments goes out only when Apple has all of them.** Until then nothing was sent, and a kill leaves nothing to repeat. An upload that breaks off is tried twice more, without what Apple has by then.
7. **Moving files does not hold up messages.** Three transfers at a time; the others wait. One that moves nothing for 30 seconds is broken off.
8. **What is new about a conversation is in the inbox before the conversation is written down as changed.** So a kill in between tells it again under the same key, and does not lose it.
9. **A change of a group follows from Apple's answer, not from having sent it.** It is recorded and counted before it goes out, and never sent twice. Only the 5032 of rule 3 repeats it.

10. **What is done to a message is done to that one, once, or not at all.** Whose it is and whether Apple still allows it is looked up in `messages/`, once when it is asked for and again right before it goes out. It is recorded like a message, and never sent twice by itself. An edit or taking back counts when Apple has taken it, not before.
11. **What a sender has taken back is not handed over any more**: neither its text nor its attachments, nor an edit of it, whether it is taken back before or after it arrived here. Whoever has been offered it and has not taken it is offered it again without. What a client has taken already is its own to remove.
12. **Only the sender of a message can edit it or take it back, and only someone in the conversation react to it.** Anything else is told as `other` and changes nothing. While a message cannot be read yet, what its sender does next waits behind it.
13. **A receipt counts for the address that sent it, once.** It is written down after the event that tells of it is safe, so a kill in between tells it again under the same key and does not lose it. That another device of the account has a message is no delivery. It never says anything of anyone else, and a missing one leads to nothing.
14. **What passes is not kept.** That someone types is told to a client that asked for it and is connected, with Apple's time of it, and to nobody later. It counts only from someone who is in the conversation, and makes no conversation known.
15. **That a message was read, or that the account types, is said only when a client asks for it**, to those whom it concerns, once. If it breaks off or Apple refuses it, it is not said again. Of two requests about typing in one conversation, the later one counts.

Why conversations are kept at all: whoever writes to a group has to name everyone in it, and whoever changes one has to count the changes. Apple tells a device both only as they happen, and there is nobody to ask later. What a message or a change says of a group counts when its sender is in the group, as far as is known, and when it is not older than what is known: by Apple's count of changes, else by its time. For a minute after a change, a message of someone who may not have heard of it does not undo it.

What it cannot guarantee:

- How long Apple keeps what was not acknowledged, and how often it sends it again. That is Apple's.
- A kill in the milliseconds between writing a message to the connection and saving the ratchet can make the next message to that device use the same key. imsg encrypts and sends in one call, so this cannot be closed from outside.
- An interrupted download goes on from the containers it has whole. How large Apple makes them is Apple's.
- When Apple does not say on the connection where a content is, it is asked over HTTPS, as imsg does. imsg has a third, older way after that, which this does not.
- That everyone in a group followed a change. Apple says that it took it, and no more.
- Which change won when two people make one at the same moment. The one with the higher count, then the later one, counts here.
- A kill in the milliseconds between a change going out and imsg's id for it being written down leaves that change `unconfirmed`, whatever Apple answers: imsg chooses the id itself and tells it afterwards.
- The same for a reaction, an edit or taking back: a kill in those milliseconds leaves it `unconfirmed`. It is not done twice.
- That a device shows a reaction, an edit or that something was taken back. Apple says that it took it. A receipt may name a reaction; none comes for the others.
- That a read receipt or a typing indicator was shown, or even arrived. `accepted` is for typing only, and is Apple's word for having taken it. For a read receipt there is only `dispatched`: Apple's answer, if there is one, would carry the message's id, and so would its answer to "delivered".
- That a `failed` receipt means what it says. imsg reads it, and does not say who makes it.
- An account that is in a group under two of its addresses sees the other one as somebody else.
- A message it cannot decrypt is reported as `unreadable`. Its content is lost to this device.

## The protocol: `appport.imessage-bridge/1`

One JSON object per line, on a Unix socket. A client that finds another `protocol` in `hello` must not go on.

| From the bridge | |
|---|---|
| `hello`, `status` | `{protocol, bridge, account, connected, registrationExpiresAt, registrationNeeded, files, acts}`; `acts` is what this bridge can do besides sending and receiving (`react`, `reply`, `edit`, `unsend`, `delivery`, `read.receipts`, `read.mark`, `typing`, `typing.send`; absent before there was any of it), `files` names the directory beside the socket where files change hands |
| `event` | `{seq, event}`; `event.kind` is `message`, `delivered`, `read`, `other`, `unreadable` or, for a client that asked, `attachment`, `conversation`, `reaction`, `edit` or `unsend`. Offered again on every connection until taken |
| `typing` | `{guid, conversation, sender, typing, at}`, for a client that sent `presence`. Not an event: it has no `seq`, is not offered again, and is in no file |
| `result` | `{call, ok, value}` or `{call, ok: false, error: {code, message}}` |

| To the bridge | |
|---|---|
| `ack {seq}` | The event is stored: forget it |
| `resolve {call, handles}` | How many devices each handle has |
| `send {call, guid, to, text, attachments?}` | Answers `accepted`, or `invalid`, `in_progress`, `not_connected`, `lookup_failed`, `not_reachable` (`handles`), `upload_failed`, `not_sent`, `rejected` (`status`), `unconfirmed`. An attachment is `{file, name, mimeType, size, sha256}`: a name in `files`, which the bridge deletes when it has it no longer to send |
| `send {…, group}` instead of `to` | Into a known group, whoever is in it when it goes out. Also `unknown_conversation`, `not_a_member` |
| `send {…, to, new: true, name?}` | Begins a new group |
| `send {…, replyTo}` | An answer to that message, with or without attachments. Also `unknown_message` (in this conversation), `message_unsent` |
| `act {call, guid, conversation, message, do, …}` | `do` is `react` (with `reaction`: `love`, `like`, `dislike`, `laugh`, `emphasize`, `question`, or `emoji` and which `emoji`; and `remove`), `edit` (with `text`) or `unsend`. Answers like `send`, and also `unknown_conversation`, `not_a_member`, `unknown_message`, `message_unsent`, `not_own_message`, `unsupported_message`, `too_late`, `edited_too_often`, `unsupported_reaction` (`handles`), `busy` |
| `receipts {call, guid}` | `{sent, sender, conversation, by}`: the record of sending it, or `null`; whose it is; and `by[address]` with `delivered`, `read` and `failed`, each `{at, heard}`, `failed` with `status`, and `read` with `here` if this bridge said so itself. Or `unknown_message` |
| `read {call, conversation, message}` | Tells its sender and the account's other devices that it was read: `{state: "dispatched", at}`. Or `unknown_conversation`, `not_a_member`, `unknown_message`, `message_unsent`, `own_message`, `not_reachable`, `not_connected`, `lookup_failed`, `not_sent`, `unconfirmed` |
| `typing {call, conversation, typing}` | Tells everyone in it that the account types (`true`) or has stopped: `{state, at}` with `accepted`, or `dispatched` if Apple did not answer in 5 seconds. Also `superseded`, `rejected` (`status`) |
| `presence` | This client takes `typing` lines, from now on |
| `interactions` | This client takes the events of what is done to messages. To any other they are `other`, with `what` |
| `conversations` | This client takes the events of conversations: offer them. Before any client asked, conversations are kept and nothing is told of them |
| `list {call, kind?, participant?, after?, limit?}` | `{items, next, since}`: what has been seen, the last heard of first |
| `conversation {call, id}` | One: `{id, direct, group, participants, member, name, photo, version, first, changed, last}`, or `unknown_conversation` |
| `change {call, guid, group, from, to}` | Everyone in the group now and afterwards, without the account. Like `send`, and also `changed` if `from` is not who is in it, `busy`, `unknown_conversation`, `not_a_member` |
| `outcome {call, guid}` | What became of a message or a change: its record, `in_progress` or `unknown_message` |
| `attachments` | This client takes attachments: offer them |
| `attachment {call, id}` | What is known of one, with the client's `note`, or `unknown_attachment` |
| `fetch {call, id, max}` | Brings its content into `files` and answers `{file, size, sha256}` when it is there, or `not_connected`, `stopping`, `too_large`, `corrupt`, `unsupported`, `unavailable`, `disk` |
| `note {call, id, note, release?}` | Keeps a string with it, for whoever asks next. With `release` the file is deleted |
| `offer {call, id}` | Starts again with one: without the note, and as a new event |

**Content is never in the protocol.** A line has at most a megabyte, and names files. Everything about attachments, conversations and what is done to messages was added to version 1: a client that does not send `attachments`, `conversations`, `interactions` or `presence` sees what it saw before. Events of the kinds `delivered` and `read` have `by`, and since then `conversation` if it is known; they come once for each address, no longer once for each of its devices.

An event of kind `conversation` has `what` (`discovered`, `members`, `updated`, `participant`), the `conversation` after it, `source`, `by`, `at`, and `added` and `removed`, `changed` and `previousName`, or `handle`.

Events of the kinds `reaction`, `edit` and `unsend` have `message` (the id of the one they are about, bare, whatever Apple's reference to it looked like), `sender`, `at` (when it was done), `sentAt` and `conversation` of the message if it is known here, and `part` if it has several. A `reaction` has `reaction`, `emoji` and `added`; an `edit` has `text`, or `null` if the new text came only in a form that imsg does not read; an `unsend` has `whole`. A `message` or an `edit` that was taken back since has `unsent`, the time of that, and nothing of what was taken back.

Replacing the bridge means speaking this protocol. [`FakeBridge`](../../providers/imessage/test/support/bridge.ts) is a second, small implementation of it.

## Tests

`e2e/` runs bridges against a courier on this machine that behaves as imsg documents Apple's: it delivers nothing before a client is active, keeps a notification until it is acknowledged, and answers lookups. It also plays the content store, over plain HTTP on this machine, and on demand breaks off, refuses, corrupts or slows down a transfer. The accounts, keys and encryption are real; **the infrastructure is not Apple's, and nothing here shows that Apple behaves the same.**

```bash
cd e2e && cargo build --locked && node --test bridge.test.mjs attachments.test.mjs conversations.test.mjs interactions.test.mjs presence.test.mjs
```

Four deliberately broken bridges (acknowledge first; do not recognise repeats; do not record a send; do not save the ratchet after a send) each fail a test there. So do four more for attachments (take what the sender did not sign; tell of one before it is written down; move any number at once; fetch again what is there), and nine for conversations (believe a stranger; believe what is older; let a late message undo a change; claim a change before Apple answers; send one twice; write to who has left; write a conversation down before its event; tell a client that did not ask; name a group after its members). In these tests the other devices in a group are unmodified imsg, and so are the ones that react, edit and take back in `interactions.test.mjs`, and those that confirm, read and type in `presence.test.mjs`.

Twenty more broken bridges fail there. They do it to the wrong message; lose which message a reply answers, going out or coming in; edit what was received; tell of taking back as deleting, or take a request to delete for one; send again what is uncertain; claim it before Apple answers; tell of an edit as a new message, of a repeat again, or of what the account did itself; name a reaction as its own target; hand over what was taken back, before it came or after; believe anyone who edits, or a stranger who reacts; let an edit overtake its message; send an emoji to who cannot see it; forget Apple's limits; or do not look again before sending.

Twenty-seven more fail in `presence.test.mjs`. They call a message delivered because Apple took it; put a receipt to another person, another message, everyone, or the account itself; make a failure a delivery, somebody's, or a reason to send; make up a time; tell a repeat again, or what a client had taken before a kill; write a receipt down before its event is safe, or not at all; say "read" because someone looked or a message came, to the whole group, or of the account's own message; claim what nobody was reached with, or what Apple did not say; send typing again, let the earlier request win, or make one person a group; tell of typing in the wrong conversation, by a stranger, as a start when it is a stop, as an event that is kept, or to a client that did not ask.

The checks with a real account are [`live.mjs`](../../providers/imessage/examples/host/live.mjs), [`live-files.mjs`](../../providers/imessage/examples/host/live-files.mjs), [`live-conversations.mjs`](../../providers/imessage/examples/host/live-conversations.mjs), [`live-interactions.mjs`](../../providers/imessage/examples/host/live-interactions.mjs) and [`live-presence.mjs`](../../providers/imessage/examples/host/live-presence.mjs).
