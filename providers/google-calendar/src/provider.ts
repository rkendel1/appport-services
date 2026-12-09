/**
 * The `@appport/google-calendar` provider definition (`appport.provider/2`).
 *
 * Connections are person-owned OAuth 2.0 grants (authorization code + PKCE) run entirely by the host: this package
 * never sees a client secret, an authorization code, or a token.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type OAuth2Strategy, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";

import { DEFAULT_API_BASE, DEFAULT_TIMEOUT_MS, type GoogleCalendarRuntime } from "./http.js";
import { capabilities, SCOPES } from "./operations.js";
import { GOOGLE_CALENDAR_EVENTS, normalizePushNotification, verifyPushNotification } from "./webhooks.js";

export const GOOGLE_CALENDAR_PROVIDER_VERSION = "0.1.0";

/** Google's OAuth 2.0 endpoints. */
export const GOOGLE_OAUTH_ENDPOINTS = Object.freeze({
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  revokeUrl: "https://oauth2.googleapis.com/revoke"
});

/**
 * The extra authorization parameters a host's OAuth client configuration should send to Google:
 * `access_type=offline` is what makes Google issue a refresh token at all, and `prompt=consent` makes it issue one
 * again on a reauthorization (Google otherwise omits it for an account that consented before).
 */
export const GOOGLE_AUTHORIZATION_PARAMETERS = Object.freeze({ access_type: "offline", prompt: "consent" });

/** The hosts a host must allow this provider to reach (its egress allow-list). */
export const GOOGLE_CALENDAR_HOSTS = Object.freeze(["www.googleapis.com"]);

export function googleOAuthStrategy(endpoints: { authorizeUrl: string; tokenUrl: string; revokeUrl?: string } = GOOGLE_OAUTH_ENDPOINTS): OAuth2Strategy {
  return Object.freeze({
    kind: "oauth2",
    label: "Google account",
    authorizeUrl: endpoints.authorizeUrl,
    tokenUrl: endpoints.tokenUrl,
    ...(endpoints.revokeUrl ? { revokeUrl: endpoints.revokeUrl } : {}),
    scopes: [SCOPES.readonly, SCOPES.events],
    pkce: true,
    clientAuthentication: "client_secret_post"
  } as const);
}

/** Non-secret settings. Every field has a default. */
export const googleCalendarConfiguration = s.object({
  apiBase: s.optional(s.string({ minLength: 1, description: `Google's API origin. Default ${DEFAULT_API_BASE}` })),
  timeoutMs: s.optional(s.integer({ minimum: 100, maximum: 120_000, description: `Per-request timeout. Default ${DEFAULT_TIMEOUT_MS}` }))
});
export type GoogleCalendarConfiguration = Infer<typeof googleCalendarConfiguration>;

/** The runtime for a configuration: defaults applied, the API origin checked (https, or http on loopback). */
export function googleCalendarRuntime(config: GoogleCalendarConfiguration | undefined | null): GoogleCalendarRuntime {
  const apiBase = config?.apiBase ?? DEFAULT_API_BASE;
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new TypeError(`Google Calendar apiBase ${JSON.stringify(apiBase)} is not a URL`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new TypeError("Google Calendar apiBase must be https (http only on loopback, for a local simulator)");
  return Object.freeze({ apiBase: url.origin + url.pathname.replace(/\/+$/, ""), timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS });
}

/**
 * Builds the definition. The default uses Google's real OAuth endpoints; tests pass a simulator's (the provider's
 * identity, capabilities and contract are the same either way).
 */
export function createGoogleCalendarProvider(options: { oauth?: { authorizeUrl: string; tokenUrl: string; revokeUrl?: string } } = {}): ProviderDefinition<GoogleCalendarConfiguration, GoogleCalendarRuntime> {
  return defineProvider<GoogleCalendarConfiguration, GoogleCalendarRuntime>({
    id: "googlecalendar",
    version: GOOGLE_CALENDAR_PROVIDER_VERSION,
    contract: PROVIDER_CONTRACT_V2,
    description: "Google Calendar: calendars, events (with incremental sync), free/busy, and push channels, for a person's connected Google account.",
    display: { name: "Google Calendar", icon: "google-calendar.svg", docs: "https://developers.google.com/calendar/api/v3/reference", category: "productivity" },
    configuration: googleCalendarConfiguration,
    connections: { owners: ["person"], strategies: [googleOAuthStrategy(options.oauth)] },
    capabilities,
    webhooks: {
      verify: (raw, headers, secrets, now) => verifyPushNotification(raw, headers, secrets, now),
      normalize: (event) => normalizePushNotification(event),
      events: GOOGLE_CALENDAR_EVENTS
    },
    async start(context) {
      return { runtime: googleCalendarRuntime(context.config), health: () => ({ state: "ready" as const }) };
    }
  });
}

export const googleCalendar = createGoogleCalendarProvider();

export default googleCalendar;
