# @appport/microsoft-calendar

Microsoft Outlook Calendar through Microsoft Graph v1.0 as an `appport.provider/2` provider package: calendars,
events (with delta sync), free/busy and change notifications, for a person's connected Microsoft account, using
**delegated permissions only**. The host (AppPort Services) runs OAuth, holds the tokens, authorizes every call with
AuthBoundry and records evidence; this package never sees a client secret or token.

**Status: verified against the included Graph simulator only.** Not run against Microsoft. See
`docs/integrations/MICROSOFT_CALENDAR.md` in the repository for Entra app registration, consent, webhook endpoint,
renewal, rate limits and live-test prerequisites.

```ts
import microsoftCalendar, { createMicrosoftCalendarProvider, MICROSOFT_ADDITIONAL_SCOPES, MICROSOFT_CALENDAR_HOSTS, microsoftCalendarSync } from "@appport/microsoft-calendar";

const definition = createMicrosoftCalendarProvider({ tenant: "organizations" }); // common | organizations | consumers | <tenant id or domain>
```

## Operations

| Capability | Graph | Delegated permission (any of) |
|---|---|---|
| `calendars.list`, `calendars.get` | `/me/calendars`, `/me/calendar` | Calendars.ReadBasic / Read / ReadWrite |
| `events.list` (calendarView with a window) | `…/calendarView`, `…/events` | Calendars.Read / ReadWrite |
| `events.delta` | `…/calendarView/delta` | Calendars.Read / ReadWrite |
| `events.get` | `/me/events/{id}` | Calendars.Read / ReadWrite |
| `events.create` (`reference` → `transactionId`), `events.update` (`ifMatch`), `events.delete` | `…/events`, `/me/events/{id}` | Calendars.ReadWrite |
| `schedule.get` | `/me/calendar/getSchedule` | Calendars.ReadBasic / Read / ReadWrite |
| `subscriptions.create`, `.renew`, `.delete` | `/subscriptions` | Calendars.Read / ReadWrite |

All capability names are prefixed `microsoftcalendar.`. Consequential operations require an idempotency key. Errors:
429 and 503/504 with `Retry-After` → `RATE_LIMITED`; 409/412 → `CONFLICT`; 410 → `microsoftcalendar.GONE` (start a new
delta round); a 5xx on a write → unknown outcome (re-send `events.create` with the same `reference`).

## Notifications

`clientState(secret, nonce?)` builds a subscription's clientState (`nonce.HMAC`); `verifyNotifications` is the
host's webhook verifier (every notification's clientState must verify with a current or previous secret; all-expired
deliveries are stale); `validationResponse(query)` answers Graph's endpoint validation request. With the Services
sync engine (`sync: microsoftCalendarSync`) none of this is application code.

## Sync adapter

`microsoftCalendarSync` maps delta sync, subscriptions, renewal and lifecycle notifications onto Services' calendar
sync engine; `toCalendarEventDraft` normalizes to `appport.calendar.event/1` (UTC instants, all-day dates, Graph
recurrence kept native, the package's projection kept as `source`).

## Deviations (recorded)

- `providerConformance` check 5: 4 sub-checks fail by construction (clientState is in the body; no signature header,
  no timestamp). Pinned in `test/provider.test.ts`.
- Subscription lifetime 4,230 minutes (conservative); `transactionId` dedupe as modeled by the simulator. Both to be
  confirmed live.
- `/me` only (no shared or delegated mailboxes); no application permissions.

## Tests

```bash
npm test
```

15 tests against `@appport/microsoft-calendar/testing` (the Graph simulator, never imported by the main entry):
conformance, declarations, OAuth strategy and tenants, refresh-token rotation and consent removal, paging, events
with transactionId and If-Match, delta with removals and expiry, least privilege, error mapping and unknown outcome,
free/busy, subscriptions with validation, clientState verification, handshake, sync normalization. Services host
composition: `tests/microsoft-calendar-host.test.ts` in the repository root (10 tests).
