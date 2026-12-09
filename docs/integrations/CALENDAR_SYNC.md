# Calendar sync and the normalized calendar event (2026-12-09)

How Services keeps a person's calendar in sync for an application, for Google Calendar and Microsoft Outlook, with
one engine and two small provider adapters. Code: `src/integrations/sync-contract.ts` (the adapter contract and the
event model), `sync-store.ts` (durable state), `sync.ts` (the engine); `providers/*/src/sync.ts` (adapters).
Evidence: `tests/microsoft-calendar-host.test.ts`, `tests/google-calendar-sync.test.ts`, both package suites. All
against simulators.

## Why one engine (and why only this much)

Comparing the two providers mechanism by mechanism decided what is shared:

| Concern | Google Calendar | Microsoft Graph | Shared? |
|---|---|---|---|
| Incremental sync | `events.list` + `syncToken`, `nextPageToken` | `calendarView/delta` + `deltaLink`, `nextLink` | **yes**: cursor + page loop in the engine; the adapter maps names |
| Cursor expiry | 410 → `googlecalendar.GONE` | 410 → `microsoftcalendar.GONE` | **yes**: adapter names the code; engine starts one full round |
| Deletions | `status: cancelled` | `@removed` | adapter maps both to `removed: true` |
| Window | none (Google refuses a window with a sync token) | required (calendarView) | adapter decides; engine stores the window |
| Push registration | `events.watch` (channel) | `POST /subscriptions` | **yes**: lifecycle in the engine; adapter builds the call |
| Push authentication | `X-Goog-Channel-Token` header = HMAC(secret, channel id) | `clientState` in the body = nonce.HMAC(secret, nonce) | partly: secret custody + signing function shared; verification provider-specific |
| Endpoint validation | none | `validationToken` handshake on creation | provider-specific hook (`handshake`), window in the engine |
| Renewal | impossible: watch anew, stop the old channel | `PATCH` expiration | **yes**: engine renews if the adapter can, else resubscribes |
| Lifecycle signals | `sync` message only | `missed`, `reauthorizationRequired`, `subscriptionRemoved` | **yes**: normalized signals; Google produces fewer |
| Missed notifications | undetectable | sometimes signalled (`missed`) | **yes**: reconciliation timer for both |
| Throttling | 403 `rateLimitExceeded`, 429 | 429, 503 + `Retry-After` | provider maps to `RATE_LIMITED`; jobs back off |
| Idempotent create | event id derived from reference | `transactionId` derived from reference | provider-specific (package level) |
| Time zones | IANA | UTC on request; Windows or IANA names in original zone | model carries instant (UTC) + provider zone name |
| Recurrence | RFC 5545 lines | pattern/range object | **no**: kept in provider format |

Not generalized: OAuth details (already shared by the integration host), event creation and editing (applications
use each provider's typed capabilities), free/busy, and anything a third provider might need. The adapter contract has
exactly the operations both providers use. A provider package implements it structurally and does not import
Services.

## Normalized calendar event: `appport.calendar.event/1`

| Field | Google | Microsoft | Notes |
|---|---|---|---|
| `provider`, `connectionId` | host | host | |
| `calendarId` | calendar id | calendar id or `default` | as the subscription names it |
| `externalId` | event id | event id | |
| `version` | etag | changeKey (etag fallback) | dedupe key with id |
| `removed` | status cancelled | `@removed` | then only ids/version are meaningful |
| `status` | confirmed / tentative / cancelled | confirmed / cancelled (`isCancelled`) | Graph has no event-level tentative (that is `showAs`) |
| `title`, `description`, `location` | summary, description, location | subject, body, location.displayName | |
| `descriptionType` | null (Google does not declare it) | text / html | |
| `organizer` | email (no name in projection) | email + name | |
| `attendees[]` | email, displayName, responseStatus, optional, resource | address, name, response, type | responses mapped to accepted/declined/tentative/needsAction/none |
| `start`, `end` | `{kind:'instant', instant, timeZone}` or `{kind:'date', date}` | same; all-day from UTC midnight | instant always UTC `Z` |
| `allDay` | start has `date` | `isAllDay` | |
| `instanceKind`, `seriesId` | series / occurrence (from recurringEventId) / single | single / series / occurrence / exception | Google cannot distinguish occurrence from exception here |
| `recurrence` | `{format:'rrule', rules}` | `{format:'graph', pattern, range}` | not converted |
| `iCalUid`, `updatedAt`, `link` | iCalUID, updated, htmlLink | iCalUId, lastModifiedDateTime, webLink | |
| `source` | the package's projection | the package's projection | **not authoritative**; nothing the model drops is lost relative to the projection |

### Fields that cannot be normalized reliably

- **Recurrence**: RRULE and Graph's pattern/range differ (e.g. Graph `relativeMonthly` with `index: last` ↔ RRULE
  `BYSETPOS=-1` converts; many RRULE forms such as `BYHOUR`, `EXRULE` and some `RDATE` uses have no Graph
  equivalent). Kept native.
- **Time zone names**: Windows names (Microsoft) are not converted to IANA. The instant is exact; the zone is a label.
- **Occurrence vs exception on Google**: not knowable from the event alone.
- **Description format on Google**: may contain HTML; type not declared.
- **Tentative**: Google's event status vs Graph's `showAs`; different concepts, only event status is mapped.
- **Fields outside the projections** (reminders, colors, conference data, extended properties, categories,
  sensitivity, online meeting): not in either package's projection, so not in `source` either. Adding them is a
  provider package change.

## Lifecycle

```
integrations.subscriptions.create (as the person; AuthBoundry decides; signing secret used in custody)
  → state creating (+ handshake window) → provider subscribe call (through the gateway, evidence recorded)
  → active, digest(clientState) stored, initial sync job, maintenance job scheduled

notification → webhooks.receiveWebhook (verify with rotation, dedupe <provider>:<id>)
  → host-reserved handler → route by external id + tenant + app + integration → compare clientState digest
  → changed / missed: sync job · reauthorization_required: renew now · removed: resubscribe · sync: nothing

sync job (as the service principal on the person's behalf) → lease → pages since cursor → validate each draft
  → record (subscription, externalId, version) once, with a per-subscription sequence → new cursor → listeners

maintenance job (scheduled) → renew when within 20% of max lifetime (PATCH or resubscribe + stop old)
  → reconcile when the last sync is older than 6 h → schedule next; retry in 5 min on failure
```

States: `creating → active`, `renewal_failed`, `expired`, `stopped` (deleted or connection revoked), `failed`
(creation refused). Stopping increments a generation; maintenance jobs from an older generation do nothing.

### Delivery guarantees

- **At least once, no duplicate states.** A notification may be delivered more than once and a sync may read the same
  event state more than once (overlapping pages, resyncs). The record id is a hash of (subscription, externalId,
  version) written with `requireAbsent`, so each state is recorded once. **Not exactly once**: a listener
  (`onCalendarEvent`) is called after the record is durable and may miss a call if the process stops; the durable
  record (`integrations.events.read` by sequence) is the source of truth for consumers.
- **Order** per subscription: sequence numbers are assigned under the subscription's sync lease, in the order the
  provider returns changes. Neither provider guarantees change order across pages; only the per-subscription
  sequence is guaranteed.
- **Missed notifications** are recovered by `missed` signals (Graph), the reconciliation interval (both), and manual
  `integrations.sync.run`.
- **Gaps that remain**: after a cursor expires, the full round re-reads current events but cannot see events
  deleted during the gap (neither provider reports them without a cursor). Events outside Graph's window are not
  synced. Event listing scans at most 10,000 records per call in memory (fine for one subscription; an index is needed
  at scale).

## Authorization

| Step | Principal | Capability (AuthBoundry) | Resource |
|---|---|---|---|
| create / read / delete subscription | the person | `integrations.subscriptions.*` | `integration_subscription` {provider, connection, calendar, inboundIntegration} |
| read events | the person | `integrations.events.read` | same |
| manual sync | the person | `integrations.sync.run` | same |
| background sync | service principal, `enqueuedBy` = the person | `integrations.sync.run` + provider capability | same, then `integration_connection` |
| renewal / reconcile | service principal, `enqueuedBy` = the person | `integrations.subscriptions.maintain` (not invocable by request) + provider capability | same |

Ownership: a person-owned connection is used only by its person or work that person caused. No new authorization
system: the gateway, AuthBoundry and the existing system-job queue (no new scheduler).

## Durable state

| Collection | Holds | Never holds |
|---|---|---|
| `integration_subscriptions` | state, external id, expiry, sha256(clientState), cursor, window, sequence, counters, last error, lease, generation | secrets, tokens, clientState |
| `integration_events` | normalized event, type, sequence, sync run id | tokens |

Both are reserved (service-owned).
