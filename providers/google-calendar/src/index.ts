/**
 * `@appport/google-calendar`: Google Calendar as an `appport.provider/2` provider package.
 *
 *   import googleCalendar from "@appport/google-calendar";
 *   import { channelToken, GOOGLE_AUTHORIZATION_PARAMETERS, GOOGLE_CALENDAR_HOSTS } from "@appport/google-calendar";
 *
 * The simulator is in `@appport/google-calendar/testing`, which this entry never imports.
 */
import { googleCalendar } from "./provider.js";

export {
  googleCalendar,
  createGoogleCalendarProvider,
  googleOAuthStrategy,
  googleCalendarRuntime,
  GOOGLE_AUTHORIZATION_PARAMETERS,
  GOOGLE_CALENDAR_HOSTS,
  GOOGLE_CALENDAR_PROVIDER_VERSION,
  GOOGLE_OAUTH_ENDPOINTS,
  type GoogleCalendarConfiguration
} from "./provider.js";
export { SCOPES } from "./operations.js";
export { channelToken, normalizePushNotification, verifyPushNotification, GOOGLE_CALENDAR_EVENTS, PUSH_HEADERS } from "./webhooks.js";
export { channelIdFor, eventIdFor } from "./http.js";
export type { GoogleCalendar, GoogleCalendarEvent } from "./schemas.js";

export default googleCalendar;
