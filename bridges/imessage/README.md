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

What it cannot guarantee:

- How long Apple keeps what was not acknowledged, and how often it sends it again. That is Apple's.
- A kill in the milliseconds between writing a message to the connection and saving the ratchet can make the next message to that device use the same key. imsg encrypts and sends in one call, so this cannot be closed from outside.
- An interrupted download goes on from the containers it has whole. How large Apple makes them is Apple's.
- When Apple does not say on the connection where a content is, it is asked over HTTPS, as imsg does. imsg has a third, older way after that, which this does not.
- A message it cannot decrypt is reported as `unreadable`. Its content is lost to this device.

## The protocol: `appport.imessage-bridge/1`

One JSON object per line, on a Unix socket. A client that finds another `protocol` in `hello` must not go on.

| From the bridge | |
|---|---|
| `hello`, `status` | `{protocol, bridge, account, connected, registrationExpiresAt, registrationNeeded, files}`; `files` names the directory beside the socket where files change hands |
| `event` | `{seq, event}`; `event.kind` is `message`, `delivered`, `read`, `other`, `unreadable` or, for a client that asked, `attachment`. Offered again on every connection until taken |
| `result` | `{call, ok, value}` or `{call, ok: false, error: {code, message}}` |

| To the bridge | |
|---|---|
| `ack {seq}` | The event is stored: forget it |
| `resolve {call, handles}` | How many devices each handle has |
| `send {call, guid, to, text, attachments?}` | Answers `accepted`, or `invalid`, `in_progress`, `not_connected`, `lookup_failed`, `not_reachable` (`handles`), `upload_failed`, `not_sent`, `rejected` (`status`), `unconfirmed`. An attachment is `{file, name, mimeType, size, sha256}`: a name in `files`, which the bridge deletes when it has it no longer to send |
| `outcome {call, guid}` | What became of a message: its record, `in_progress` or `unknown_message` |
| `attachments` | This client takes attachments: offer them |
| `attachment {call, id}` | What is known of one, with the client's `note`, or `unknown_attachment` |
| `fetch {call, id, max}` | Brings its content into `files` and answers `{file, size, sha256}` when it is there, or `not_connected`, `stopping`, `too_large`, `corrupt`, `unsupported`, `unavailable`, `disk` |
| `note {call, id, note, release?}` | Keeps a string with it, for whoever asks next. With `release` the file is deleted |
| `offer {call, id}` | Starts again with one: without the note, and as a new event |

**Content is never in the protocol.** A line has at most a megabyte, and names files. Everything about attachments was added to version 1: a client that does not send `attachments` sees what it saw before.

Replacing the bridge means speaking this protocol. [`FakeBridge`](../../providers/imessage/test/support/bridge.ts) is a second, small implementation of it.

## Tests

`e2e/` runs bridges against a courier on this machine that behaves as imsg documents Apple's: it delivers nothing before a client is active, keeps a notification until it is acknowledged, and answers lookups. It also plays the content store, over plain HTTP on this machine, and on demand breaks off, refuses, corrupts or slows down a transfer. The accounts, keys and encryption are real; **the infrastructure is not Apple's, and nothing here shows that Apple behaves the same.**

```bash
cd e2e && cargo build --locked && node --test bridge.test.mjs attachments.test.mjs
```

Four deliberately broken bridges (acknowledge first; do not recognise repeats; do not record a send; do not save the ratchet after a send) each fail a test there. So do four more for attachments (take what the sender did not sign; tell of one before it is written down; move any number at once; fetch again what is there). The checks with a real account are [`live.mjs`](../../providers/imessage/examples/host/live.mjs) and [`live-files.mjs`](../../providers/imessage/examples/host/live-files.mjs).
