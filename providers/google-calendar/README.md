# @appport/google-calendar

Google Calendar as an `appport.provider/2` provider: calendars, events (with incremental sync), free/busy and push
channels, for a **person's** Google account connected through the host's OAuth 2.0 + PKCE flow.

Status: **simulator-verified only.** Every test runs against `src/testing/simulator.ts`, which models Google's
documented behavior. Nothing here has been run against Google itself (no Google Cloud OAuth client was available).
See "Not yet verified" below before relying on it.

## What the package does and does not hold

- It declares capabilities, schemas, scopes, error mapping and the push verifier.
- It never sees the OAuth client secret, an authorization code, an access token or a refresh token. The host (AppPort
  Services' integration host) runs the OAuth flow, keeps every credential in custody, attaches `Authorization: Bearer`
  to `connection.fetch` requests, and renews when due.

## Capabilities

| Capability | Effect | Needs any of | Idempotency / verification |
|---|---|---|---|
| `googlecalendar.calendars.list` | observation | `calendar.readonly` | |
| `googlecalendar.events.list` | observation | `calendar.readonly`, `calendar.events` | `syncToken` for incremental sync; expired → `googlecalendar.GONE` |
| `googlecalendar.events.get` | observation | `calendar.readonly`, `calendar.events` | by `eventId` or by creation `reference`; `null` when absent |
| `googlecalendar.events.create` | consequential | `calendar.events` | key required; event id derived from `reference` (Google 409 on duplicate → existing event answered); verified by `events.get` |
| `googlecalendar.events.update` | consequential | `calendar.events` | key required; `ifMatch` etag → `CONFLICT` when stale; unverifiable by design |
| `googlecalendar.events.delete` | consequential | `calendar.events` | key required; already-gone answers `alreadyDeleted: true` |
| `googlecalendar.freebusy.query` | observation | `calendar.readonly` | |
| `googlecalendar.events.watch` | consequential | `calendar.readonly`, `calendar.events` | key required; channel id derived from key |
| `googlecalendar.channels.stop` | consequential | `calendar.readonly`, `calendar.events` | key required |

Scopes are declared per capability in `attributes.oauthScopes`; a host refuses a capability before any request when
the person granted none of them (Google lets a person untick scopes on the consent screen).

## Hosting it in AppPort Services

```ts
import { createServices } from "@appport/services";
import googleCalendar, { GOOGLE_AUTHORIZATION_PARAMETERS, GOOGLE_CALENDAR_HOSTS } from "@appport/google-calendar";

const services = createServices({
  // …
  integrations: {
    providers: [{
      definition: googleCalendar,
      allowedHosts: [...GOOGLE_CALENDAR_HOSTS],
      oauth: {
        clientId: process.env.GOOGLE_CLIENT_ID!,
        clientSecretRef: "credential-ref:google-oauth-client", // the client secret lives in custody
        redirectUri: "https://your-app.example/integrations/callback",
        authorizationParameters: { ...GOOGLE_AUTHORIZATION_PARAMETERS } // access_type=offline, prompt=consent
      }
    }]
  }
});
```

Then: `integrations.connect` → redirect the person to `authorizationUrl` → `integrations.callback` with `code` and
`state` → invoke `googlecalendar.*` with `{ connectionId, input, idempotencyKey? }` → `integrations.revoke`.

`access_type=offline` is required: without it Google issues no refresh token and the connection expires within an
hour. `prompt=consent` makes Google issue a refresh token again on reauthorization.

## Push notifications

Google push notifications have **no body and no signature**: they say "something changed" and carry only headers.
The package makes the channel token unforgeable instead:

1. Register an inbound webhook integration for provider `googlecalendar` with a signing secret in custody.
2. Compute `channelToken(signingSecret, channelId)` where `channelId = channelIdFor(calendarId, idempotencyKey)`
   (the id `events.watch` will use), and pass it as `channelToken` with `address` = the integration's inbound URL.
3. Services verifies each notification (`X-Goog-Channel-Token` = HMAC of its own channel id under a current or
   previous secret, constant-time), dedupes on `googlecalendar:<channel>:<message number>`, and refuses deliveries
   for an expired channel.
4. On a notification, call `events.list` with the last `nextSyncToken`. The notification itself is never trusted as
   data.

Deviation from provider conformance check 5, recorded in `test/provider.test.ts`: the "tampered body" case cannot be
met, because there is no body to sign. Every other webhook check passes.

## Calendar sync (hosts that run one)

`googleCalendarSync` maps Google's incremental sync and push channels onto AppPort Services' calendar sync engine:
register the provider with `sync: googleCalendarSync` and the host creates channels (token computed in custody),
re-watches before expiry and stops the old channel (Google channels cannot be extended), reconciles on a timer
because pushes can be lost, resyncs when a sync token expires, and records normalized `appport.calendar.event/1`
events once per state. Sync covers the whole calendar: Google refuses a time window together with a sync token.
`toGoogleCalendarEventDraft` is the normalization; recurrence stays as RRULE lines. See
docs/integrations/CALENDAR_SYNC.md in the repository.

## Not yet verified (honest gaps)

- Against Google itself: OAuth consent, token exchange, refresh, revocation, the Calendar API, push delivery, the
  channel lifetime Google grants (7 days assumed).
- Without the sync engine, token computation for `events.watch` and re-watching are the application's job.
- Recurring events: only `singleEvents` passthrough; no recurrence editing.
- Calendar management (create/delete calendars, ACLs) is intentionally out of scope (it needs the broad `calendar`
  scope).

## Tests

```bash
npm test
```

14 tests: provider conformance (checks 1–4 pass, check 5 passes except the inapplicable tampered-body case),
declarations, idempotent create, unknown outcome and verification probe, least privilege, incremental sync and 410,
If-Match, idempotent delete, Google error mapping (403 rate-limit, 429, 5xx), free/busy, push channel verification,
the sync adapter (full and incremental rounds, removals, timed/all-day/recurring normalization, watch token).
The Services host composition (OAuth through custody, renewal without rotation, revocation at Google, reauthorization,
push intake and dedupe) is `tests/google-calendar-host.test.ts`; sync on the shared engine is
`tests/google-calendar-sync.test.ts`, both in the repository root.
