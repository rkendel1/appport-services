/**
 * `@appport/microsoft-calendar`: Microsoft Outlook Calendar (Microsoft Graph, delegated permissions) as an
 * `appport.provider/2` provider package, with a calendar sync adapter for hosts that run one.
 *
 *   import microsoftCalendar, { microsoftCalendarSync, MICROSOFT_ADDITIONAL_SCOPES } from "@appport/microsoft-calendar";
 *
 * The Graph simulator is in `@appport/microsoft-calendar/testing`, which this entry never imports.
 */
import { microsoftCalendar } from "./provider.js";

export {
  microsoftCalendar,
  createMicrosoftCalendarProvider,
  microsoftOAuthStrategy,
  microsoftCalendarRuntime,
  DEFAULT_AUTHORITY,
  MICROSOFT_ADDITIONAL_SCOPES,
  MICROSOFT_CALENDAR_HOSTS,
  MICROSOFT_CALENDAR_PROVIDER_VERSION,
  type MicrosoftCalendarConfiguration,
  type MicrosoftOAuthOptions
} from "./provider.js";
export { PERMISSIONS } from "./operations.js";
export { clientState, normalizeNotifications, validationResponse, verifyClientState, verifyNotifications, MICROSOFT_CALENDAR_EVENTS, type GraphNotification } from "./webhooks.js";
export { MAX_SUBSCRIPTION_SECONDS, microsoftCalendarSync, toCalendarEventDraft, type MicrosoftCalendarEventDraft } from "./sync.js";
export { transactionIdFor } from "./http.js";
export type { MicrosoftCalendar, MicrosoftCalendarEvent } from "./schemas.js";

export default microsoftCalendar;
