# iMessage

Provider: `providers/imessage` (`@appport/imessage`, 0.1.0, unreleased). Companion process: `bridges/imessage`.

**State: complete against a local stand-in for Apple's servers. Never run against Apple.** See [Evidence](#evidence).

## Architecture

```
application or agent ── AppPort ──► AppPort host ── @appport/imessage ── local socket ──► bridge ── one connection ──► Apple
   manifest, permissions,            authorization, tenants,              JSON lines,      durable inbox, sending,
   capabilities, events              records, event log                   versioned        encryption (imsg)
```

| | Owns | Knows nothing of |
|---|---|---|
| `@appport/imessage` (TypeScript, Apache-2.0) | Capabilities, schemas, permissions, tenants, event names and ids, what each failure means | Apple's protocol, keys, the bridge's files |
| Bridge (Rust, [imsg's license](../../bridges/imessage/LICENSING.md)) | The connection, acknowledgments, encryption, what has not been taken yet | AppPort, permissions, tenants, event names |

- **A hosted provider.** The operator configures the accounts and the host starts it once, like `@appport/physical`. Nothing was added to AppPort, AppPort Services, AuthBoundry or AppBoundry.
- **A separate process**, because Apple allows an account's push identity one connection, which must outlive any request; because the only open implementation is in Rust; and because its license differs.
- **The provider stores nothing.** An event is the bridge's until the application says that it has it.

Considered and left: starting `imsg` for each call (second connection, lost messages; shown in [the bridge's README](../../bridges/imessage/README.md#why-not-imsg-listen-and-imsg-send)); a fork of imsg (its public API is enough); rewriting the protocol in TypeScript (more code to maintain for the same protocol); Messages.app by AppleScript (a signed-in Mac for every account).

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

2. Start the bridge ([how](../../bridges/imessage/README.md#build-and-run)). Only its own user can open its socket, so the AppPort host runs as that user. To keep the account's keys out of the host's reach, run the two in containers with the same user id and share only a directory for the socket (`--socket`).
3. Name the account in the provider's configuration ([how](../../providers/imessage/README.md#configure)).
4. Run [`live.mjs`](../../providers/imessage/examples/host/live.mjs) with someone who has agreed to answer.

## Operations

| | |
|---|---|
| Health | `services.integrations.health()`: `degraded` with the account and the reason. `imessage.accounts.list` has `registrationExpiresAt` and `waitingEvents` |
| Renewal, before `registrationExpiresAt` or at `registration_needed` | Stop the bridge, `imsg register --force` with the same `IMSG_STATE_DIR` (imsg refuses to replace a valid certificate otherwise, because Apple counts registrations; a signer's bearer token goes in `IMSG_BAA_TOKEN`), start it. Never with the bridge running: it would be a second connection. What arrives meanwhile is Apple's to keep |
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
| Consent | Sign-in and registration happen only in `imsg setup`, by a person. No capability starts them |
| Received content | Data from strangers. An agent that reads messages and may also send them can be told by a message to send one. Give both to the same agent only behind an approval |

Received messages lie readable in `inbox/*.json` until they are taken, and in the host's event log for as long as it keeps them. The state directory lets whoever has it act as the account. Use an encrypted disk.

## Limits

- **Apple.** No API, no approval, no support. It can change the protocol or block the account at any time. Bulk or unsolicited messages will get it blocked, and are illegal in many places.
- **One connection per account**, so one bridge, on one machine. No failover.
- **Text only**; [what is left out](../../providers/imessage/README.md#not-in-this-version).
- **Phone numbers as the account's own address** need a SIM that answers Apple's silent SMS. imsg has not verified that. Email addresses do not need it. Writing *to* numbers does not either.
- **Unknown until someone runs it against Apple:** how long Apple keeps messages for a stopped bridge, how soon it repeats an unacknowledged one, how it limits sending, how long a connection lasts.

## Evidence

| Claim | Local courier, real bridge and encryption | Apple |
|---|---|---|
| Startup, one persistent connection for sending and receiving | `bridge.test.mjs`, `slice.test.mjs` | **not run** |
| A message sent and received | same | **not run** |
| On disk before it is acknowledged | `bridge.test.mjs` | not observable from outside |
| No loss and no second event id through kills at any moment | 60 messages a run: 25 to 32 kills of the bridge; 13 to 20 of bridge and host | **not run** |
| No message sent twice | `bridge.test.mjs`, `slice.test.mjs` | **not run** |
| AppPort events, to an application that knows only AppPort | `slice.test.mjs` (`consumer.mjs`) | **not run** |
| Through AppPort Services and its policy | `tests/imessage-host.test.ts`, with a stand-in for the bridge | **not run** |

`live.mjs` fills in the last column. It prints one line per step, without content or handles.
