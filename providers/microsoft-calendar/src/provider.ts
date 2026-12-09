/**
 * The `@appport/microsoft-calendar` provider definition (`appport.provider/2`).
 *
 * Connections are person-owned OAuth 2.0 grants (authorization code + PKCE) on the Microsoft identity platform,
 * run by the host. Which accounts can connect is the `tenant` of the authority:
 *
 *   common          work/school accounts of any Entra tenant, and personal Microsoft accounts
 *   organizations   work/school accounts of any Entra tenant
 *   consumers       personal Microsoft accounts only
 *   <tenant id>     one Entra tenant (a GUID or a verified domain)
 *
 * The app registration's "supported account types" must allow the same. Microsoft's identity platform has no RFC 7009
 * revocation endpoint for delegated grants: central revocation here ends the connection and deletes the tokens; the
 * consent itself is removed by the person (account settings) or an administrator (Entra enterprise applications).
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type OAuth2Strategy, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";

import { DEFAULT_API_BASE, DEFAULT_TIMEOUT_MS, type MicrosoftCalendarRuntime } from "./http.js";
import { capabilities, PERMISSIONS } from "./operations.js";
import { MICROSOFT_CALENDAR_EVENTS, normalizeNotifications, verifyNotifications } from "./webhooks.js";

export const MICROSOFT_CALENDAR_PROVIDER_VERSION = "0.1.0";
export const DEFAULT_AUTHORITY = "https://login.microsoftonline.com";

/** The hosts a host must allow this provider to reach (its egress allow-list). */
export const MICROSOFT_CALENDAR_HOSTS = Object.freeze(["graph.microsoft.com"]);

/**
 * The delegated permissions a host should always request alongside the operation permissions: `offline_access`
 * (a refresh token). Pass as the OAuth client's `additionalScopes`.
 */
export const MICROSOFT_ADDITIONAL_SCOPES = Object.freeze([PERMISSIONS.offlineAccess]);

const TENANT = /^(common|organizations|consumers|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

export interface MicrosoftOAuthOptions {
  /** Which accounts can connect (see the module comment). Default `common`. */
  readonly tenant?: string;
  /** The identity platform origin. Default https://login.microsoftonline.com (national clouds differ). */
  readonly authority?: string;
}

export function microsoftOAuthStrategy(options: MicrosoftOAuthOptions = {}): OAuth2Strategy {
  const tenant = options.tenant ?? "common";
  if (!TENANT.test(tenant)) throw new TypeError(`Microsoft tenant ${JSON.stringify(tenant)} must be common, organizations, consumers, a tenant id or a domain`);
  const authority = (options.authority ?? DEFAULT_AUTHORITY).replace(/\/+$/, "");
  return Object.freeze({
    kind: "oauth2",
    label: tenant === "consumers" ? "Microsoft account" : tenant === "common" ? "Microsoft account (work, school or personal)" : "Microsoft work or school account",
    authorizeUrl: `${authority}/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: `${authority}/${tenant}/oauth2/v2.0/token`,
    scopes: [PERMISSIONS.offlineAccess, PERMISSIONS.readBasic, PERMISSIONS.read, PERMISSIONS.readWrite],
    pkce: true,
    clientAuthentication: "client_secret_post"
  } as const);
}

export const microsoftCalendarConfiguration = s.object({
  apiBase: s.optional(s.string({ minLength: 1, description: `Graph's origin. Default ${DEFAULT_API_BASE}` })),
  timeoutMs: s.optional(s.integer({ minimum: 100, maximum: 120_000, description: `Per-request timeout. Default ${DEFAULT_TIMEOUT_MS}` }))
});
export type MicrosoftCalendarConfiguration = Infer<typeof microsoftCalendarConfiguration>;

export function microsoftCalendarRuntime(config: MicrosoftCalendarConfiguration | undefined | null): MicrosoftCalendarRuntime {
  const apiBase = config?.apiBase ?? DEFAULT_API_BASE;
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new TypeError(`Microsoft Graph apiBase ${JSON.stringify(apiBase)} is not a URL`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new TypeError("Microsoft Graph apiBase must be https (http only on loopback, for a local simulator)");
  return Object.freeze({ apiBase: url.origin, timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS });
}

export function createMicrosoftCalendarProvider(options: MicrosoftOAuthOptions = {}): ProviderDefinition<MicrosoftCalendarConfiguration, MicrosoftCalendarRuntime> {
  return defineProvider<MicrosoftCalendarConfiguration, MicrosoftCalendarRuntime>({
    id: "microsoftcalendar",
    version: MICROSOFT_CALENDAR_PROVIDER_VERSION,
    contract: PROVIDER_CONTRACT_V2,
    description: "Microsoft Outlook Calendar through Microsoft Graph: calendars, events (with delta sync), free/busy and change notifications, for a person's connected Microsoft account (delegated permissions).",
    display: { name: "Outlook Calendar", icon: "outlook-calendar.svg", docs: "https://learn.microsoft.com/graph/api/resources/calendar", category: "productivity" },
    configuration: microsoftCalendarConfiguration,
    connections: { owners: ["person"], strategies: [microsoftOAuthStrategy(options)] },
    capabilities,
    webhooks: {
      verify: (raw, headers, secrets, now) => verifyNotifications(raw, headers, secrets, now),
      normalize: (event) => normalizeNotifications(event),
      events: MICROSOFT_CALENDAR_EVENTS
    },
    async start(context) {
      return { runtime: microsoftCalendarRuntime(context.config), health: () => ({ state: "ready" as const }) };
    }
  });
}

export const microsoftCalendar = createMicrosoftCalendarProvider();
export default microsoftCalendar;
