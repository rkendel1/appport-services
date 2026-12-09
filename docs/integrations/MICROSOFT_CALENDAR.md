# Microsoft Outlook Calendar: configuration and production readiness (2026-12-09)

`@appport/microsoft-calendar` (providers/microsoft-calendar) hosted by AppPort Services. **Status: simulator-verified
only.** No Microsoft endpoint has been contacted. Nothing here may be read as "production ready". The first live
run must happen in a test tenant (see "Live verification").

## What it does

| Capability | Graph v1.0 | Delegated permission (any of) |
|---|---|---|
| `microsoftcalendar.calendars.list` / `.get` (`"default"` = the mailbox's default calendar) | `GET /me/calendars`, `/me/calendar`, `/me/calendars/{id}` | Calendars.ReadBasic, .Read, .ReadWrite |
| `microsoftcalendar.events.list` (window → calendarView, recurring occurrences expanded; else events), paged by `@odata.nextLink` | `GET …/calendarView`, `…/events` | Calendars.Read, .ReadWrite |
| `microsoftcalendar.events.delta` (incremental sync of a window; `@removed`; expired token → `microsoftcalendar.GONE`) | `GET …/calendarView/delta` | Calendars.Read, .ReadWrite |
| `microsoftcalendar.events.get` (null when gone) | `GET /me/events/{id}` | Calendars.Read, .ReadWrite |
| `microsoftcalendar.events.create` (transactionId derived from `reference`) | `POST …/events` | Calendars.ReadWrite |
| `microsoftcalendar.events.update` (`If-Match` → CONFLICT on 412) | `PATCH /me/events/{id}` | Calendars.ReadWrite |
| `microsoftcalendar.events.delete` (404 → `alreadyDeleted`) | `DELETE /me/events/{id}` | Calendars.ReadWrite |
| `microsoftcalendar.schedule.get` (free/busy of several people, rooms, resources) | `POST /me/calendar/getSchedule` | Calendars.ReadBasic, .Read, .ReadWrite |
| `microsoftcalendar.subscriptions.create` / `.renew` / `.delete` | `POST/PATCH/DELETE /subscriptions` | Calendars.Read, .ReadWrite |

All responses are requested with `Prefer: outlook.timezone="UTC"`. Every consequential operation requires an
idempotency key and says why it cannot be verified by a read (`unverifiable`). Throttling (429, and 503/504 with
`Retry-After`) is `RATE_LIMITED` with the delay; a 5xx on a write is an unknown outcome, never retried automatically.

## Delegated, never application, permissions

The package declares delegated permissions only and acts as the signed-in person (`/me`). It never requests
application permissions (`Calendars.Read` as an app role, which reads every mailbox in a tenant) and the host has no
path that would substitute an app-only token for a person's grant: the connection strategy is the authorization
code grant, owners are `person` only, and the client-credentials grant is not implemented for this provider.
Application access would be a different provider registration with its own owner kind (`application`), its own
admin-consented app roles and its own review. It is not built, deliberately.

| | Delegated (this package) | Application (not built) |
|---|---|---|
| Acts as | the signed-in person | the app itself, every mailbox in the tenant unless limited by an application access policy |
| Consent | the person, or an admin on their behalf | always an administrator |
| Token | authorization code + PKCE, refresh token | client credentials, no person |
| Access ceiling | the person's own access ∩ granted permissions | the app role, across the tenant |

## Microsoft Entra app registration

1. **Register an application** in the Entra admin center (App registrations → New registration).
2. **Supported account types** must match the provider's `tenant`:

   | `createMicrosoftCalendarProvider({ tenant })` | Account types in the registration |
   |---|---|
   | `common` (default) | Accounts in any organizational directory and personal Microsoft accounts |
   | `organizations` | Accounts in any organizational directory (multitenant) |
   | `consumers` | Personal Microsoft accounts only |
   | a tenant id (GUID) or verified domain | Accounts in this organizational directory only (single tenant) |

   National clouds use another `authority` (e.g. `https://login.microsoftonline.us`) and Graph `apiBase`; not tested.
3. **Redirect URI**: platform *Web*, exactly the host's `oauth.redirectUri` (e.g.
   `https://app.example.com/integrations/callback`). HTTPS only (Entra allows `http://localhost` for development).
4. **Client secret** (Certificates & secrets): store it in Services custody and set `oauth.clientSecretRef`. The host
   authenticates with `client_secret_post` as the strategy declares. Certificates (private_key_jwt) are not
   implemented. Secrets expire (max 24 months): rotate by storing the new value under the same reference.
5. **API permissions**: Microsoft Graph, *Delegated*: `Calendars.ReadBasic`, `Calendars.Read`, `Calendars.ReadWrite`
   (only those the application needs; the host requests per capability set, see below) and `offline_access`.
   Do not add `User.Read` unless something else needs it.
6. **Admin consent**: these delegated permissions are user-consentable by default. Tenants that disable user consent
   (or require admin approval workflows) need an administrator to grant consent for the organization, e.g. via
   `https://login.microsoftonline.com/{tenant}/adminconsent?client_id={client id}`. Until then the person's
   authorization ends with an error and the connection stays `pending_authorization` → `failed`.

### Host configuration

```ts
import { createMicrosoftCalendarProvider, MICROSOFT_ADDITIONAL_SCOPES, MICROSOFT_CALENDAR_HOSTS, microsoftCalendarSync } from '@appport/microsoft-calendar';

createServices({
  // …
  integrations: {
    providers: [{
      definition: createMicrosoftCalendarProvider({ tenant: 'organizations' }),
      allowedHosts: [...MICROSOFT_CALENDAR_HOSTS],            // graph.microsoft.com
      oauth: {
        clientId: '<application (client) id>',
        clientSecretRef: 'credential-ref:microsoft-oauth-client',
        redirectUri: 'https://app.example.com/integrations/callback',
        additionalScopes: [...MICROSOFT_ADDITIONAL_SCOPES], // offline_access: a refresh token
        unrequestedScopePolicy: 'record',                   // see "Scopes Entra reports"
      },
      sync: microsoftCalendarSync,                           // optional: subscriptions + normalized events
    }],
  },
});
```

The token endpoint host (`login.microsoftonline.com`) is reached by the host's OAuth client, not by the provider; the
provider's egress allow-list is Graph only.

### Scopes Entra reports

Entra's token response lists every delegated permission the person has consented to for this application, not only
those requested (e.g. `User.Read` granted earlier, or by an admin for the organization). Services' default policy
(`refuse`) treats an unrequested scope as silent expansion and fails the connection, which is right for providers that
echo the request. For Entra, `unrequestedScopePolicy: 'record'` keeps the connection, grants it only the requested
permissions (capability checks use those), and records the rest as `unrequestedScopes` for review. Neither policy
lets a capability use a permission the application did not ask for. `offline_access` is requested through
`additionalScopes` because it is not an operation permission and Entra does not echo it.

## Credential lifecycle

| Event | Behavior (simulator-verified) |
|---|---|
| Connect | authorization code + PKCE S256 on `/{tenant}/oauth2/v2.0/authorize`; state stored as sha256, single use |
| Access token expiry | renewed before use (skew) and once on a 401; single flight in process + durable lease |
| Refresh-token rotation | Entra returns a new refresh token on every renewal; the host replaces the stored one. The simulator refuses the spent one, which is stricter than Entra and catches a host that forgets |
| Consent removed (person: account.microsoft.com / myapps; admin: Enterprise applications) | renewal fails `invalid_grant` → connection `reauthorization_required`; reconnecting keeps the connection id |
| Conditional access, password reset, token lifetime policies | appear as `invalid_grant` / `interaction_required` on renewal → `reauthorization_required` (not simulated beyond `invalid_grant`) |
| Revocation (`integrations.revoke`) | Microsoft has no RFC 7009 endpoint for delegated grants: recorded as `providerRevocation: not_supported`; the connection is revoked locally first, its subscriptions are deleted at Graph, tokens are removed from custody. The consent itself stays until the person or an admin removes it |

## Change notifications

Services' calendar sync engine (CALENDAR_SYNC.md) manages Graph subscriptions on the person's behalf.

- **Endpoint**: one inbound webhook integration per application and provider (`webhooks.integrations.register`,
  `provider: microsoftcalendar`, `signingCredentialRef` → a random secret in custody). Its public HTTPS URL is passed
  as `address` when creating a subscription and is used as both `notificationUrl` and `lifecycleNotificationUrl`.
- **Validation request**: Graph sends `?validationToken=…` to the endpoint when a subscription is created (and
  answers 400 if the endpoint does not echo it within 10 seconds). Services has no HTTP listener of its own: the
  host's route must call `services.integrations.handshake({ integrationId, query })` first and, when it answers,
  respond `200 text/plain` with its body; otherwise pass the request to `services.webhooks.receiveWebhook`. The
  handshake is answered only while a subscription for that integration is being created (2-minute window), so the
  endpoint is not a general echo service.
- **clientState**: `<nonce>.<HMAC-SHA256(secret, "microsoftcalendar.clientState\0" + nonce)>`, computed inside
  custody (the adapter receives a signing function, never the secret). Every notification's clientState must verify
  with the current or previous secret, and its digest must match the one stored for that subscription; otherwise the
  delivery is refused or the notification ignored. clientState is a shared secret echoed in the body, not a signature
  of the body (see "Deviations").
- **Response time**: Graph expects a 2xx within about 3 seconds and throttles or drops slow endpoints. The host's
  inbound path verifies, dedupes and enqueues a sync job; the provider call happens in the job.
- **Lifecycle**: `missed` → a sync run; `reauthorizationRequired` → renew now; `subscriptionRemoved` → subscribe anew.
- **Renewal**: the maintenance job renews (PATCH) when within 20% of the maximum lifetime of expiry, and subscribes
  anew if Graph no longer knows the subscription. Maximum lifetime used: **4,230 minutes**, the long-standing
  documented limit for Outlook resources; Microsoft's current limit may be longer. Using a shorter lifetime is safe;
  confirm live before raising it.
- **Encrypted rich notifications** (`includeResourceData`) are not used: notifications are hints and the host reads
  changes with delta, so no resource data and no encryption certificate are needed.

## Rate limits

Graph throttles per app per mailbox (Outlook: on the order of 10,000 requests per 10 minutes and 4 concurrent
requests per mailbox, per Microsoft's published limits at the time of writing). The provider surfaces 429/503 with
`Retry-After` as `RATE_LIMITED` and never retries itself; the sync engine's job retry backs off. Delta paging
(`odata.maxpagesize`) and one sync run per subscription at a time (lease) keep the request rate proportional to
change volume. Not load-tested.

## Deviations and limits (recorded)

| Item | Detail |
|---|---|
| providerConformance check 5 | 4 sub-checks fail by design: Graph has no signature header and no signed timestamp; the credential is clientState inside the body. Pinned exactly in the package test; `verifyNotifications`' own tests cover rotation, forgery, tampering (malformed), staleness (subscription expiry) |
| Body integrity | a modified notification with a valid clientState verifies. Harmless here: notifications carry no data that is trusted (they trigger a delta read) |
| Time zones | the provider asks for UTC. A non-UTC answer (should not happen) is not guessed at: the normalized time is null. Windows time zone names in `originalStartTimeZone` are passed through, not converted to IANA |
| All-day events | date = nearest UTC midnight of the answered start; exact for zones within ±12 h |
| Sync window | delta covers a calendarView window (default −30 / +365 days); events outside it are not synced |
| transactionId | dedupes retried creates in the simulator; Graph documents the property but not the dedupe window. Verify live |
| getSchedule, Calendars.ReadBasic on personal accounts | Microsoft documents limits for personal Microsoft accounts; not verified |
| Shared / delegated mailboxes (`/users/{id}`) | not implemented: `/me` only |

## Live verification (prerequisites, not done)

1. A Microsoft 365 developer or test tenant (no production mailboxes), and a personal Microsoft account for the
   `common` path.
2. An app registration as above with a redirect URI on a test host, and its client secret in a test custody.
3. A public HTTPS endpoint (tunnel) routed to `handshake` + `receiveWebhook`.
4. An opt-in suite (like Stripe's test-mode suite) that: connects; lists calendars; creates, updates, deletes an
   event; runs delta twice; creates a subscription; edits the event in Outlook and observes a notification and a
   recorded normalized event; renews; deletes the subscription; revokes. Recording what differs from the simulator.
5. Then decide the maximum subscription lifetime, the transactionId claim, personal-account limits.

Owner decision needed: D-4 in IMPLEMENTATION_PLAN.md.
