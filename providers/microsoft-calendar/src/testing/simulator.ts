/**
 * A deterministic stand-in for the Microsoft identity platform and Microsoft Graph (calendar subset), for tests and
 * local development. It is a simulator, not Microsoft: every test that uses it proves behavior against the simulator
 * only. What it models, from Microsoft's documentation:
 *
 *   OAuth   /{tenant}/oauth2/v2.0/authorize + /token; authorization codes bound to client, redirect URI, scopes and a
 *           PKCE S256 challenge, single use; client_secret_post; a refresh token only with `offline_access`; refresh
 *           grants that ROTATE the refresh token (the old one stops working: stricter than Entra, which may keep it
 *           valid until it expires, so a host that fails to store the new one is caught); the token response's `scope`
 *           lists short permission names and every permission the person consented to for the app before
 *           (`previouslyConsented`), not only the requested ones; the person or an admin removing consent
 *           (`revokeConsent`: refresh fails with invalid_grant, access tokens 401). No revocation endpoint.
 *   Graph   /v1.0/me/calendars, /me/calendar, events, calendarView, calendarView/delta with @odata.nextLink /
 *           @odata.deltaLink and @removed, expirable delta tokens (410), events by id with @odata.etag and If-Match
 *           (412), transactionId de-duplication on create, getSchedule, /subscriptions with a synchronous validation
 *           request to notificationUrl, PATCH renewal, DELETE; delegated permissions per operation (403).
 *   Push    change notifications batched per URL with clientState; lifecycle notifications (missed,
 *           reauthorizationRequired, subscriptionRemoved); dropped notifications (`dropPendingNotifications`).
 *   Faults  `failNext` (error status, optionally after applying: a lost answer), `throttle` (429 + Retry-After).
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

type Obj = Record<string, any>;

export const PERMISSION = { readBasic: "Calendars.ReadBasic", read: "Calendars.Read", readWrite: "Calendars.ReadWrite", offline: "offline_access" } as const;
const MAX_SUBSCRIPTION_MINUTES = 4230;

export interface SimulatorRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export interface SimulatorFault {
  readonly path: string;
  readonly method?: string;
  readonly status: number;
  readonly code?: string;
  readonly afterApply?: boolean;
  readonly retryAfter?: string;
}

/** Graph's validation request to a notification URL: answer `{ status, body }` as the endpoint would. */
export type Validator = (url: string, validationToken: string) => Promise<{ status: number; body: string }>;
/** Delivers one notification POST to a URL; answers the endpoint's status. */
export type Deliver = (url: string, body: string) => Promise<number>;

interface Code { clientId: string; redirectUri: string; scopes: string[]; challenge: string; used: boolean; expiresAt: number }
interface Token { scopes: string[]; expiresAt: number; revoked: boolean }
interface Refresh { scopes: string[]; revoked: boolean }
interface Subscription { id: string; resource: string; calendarId: string; notificationUrl: string; lifecycleNotificationUrl?: string; clientState: string; expiration: number; removed: boolean }

export interface GraphSimulatorOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly tenant?: string;
  readonly accessTokenSeconds?: number;
  readonly account?: string;
  /** Permissions the person consented to for the app earlier; Entra reports them in every token response. */
  readonly previouslyConsented?: readonly string[];
  readonly now?: () => number;
  readonly validator?: Validator;
  readonly deliver?: Deliver;
  /** Default page size (Graph honours `Prefer: odata.maxpagesize`). */
  readonly pageSize?: number;
}

export class GraphSimulator {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tenant: string;
  readonly account: string;
  readonly requests: { method: string; path: string; status: number }[] = [];
  /** Every notification POST attempted: url, body, the endpoint's status. */
  readonly deliveries: { url: string; body: Obj; status: number }[] = [];
  origin = "http://127.0.0.1:0";
  /** The origin paging links carry: Graph's own, so a provider that checks links against its apiBase accepts them. */
  linkOrigin = "https://graph.microsoft.com";
  validator?: Validator;
  deliver?: Deliver;

  #now: () => number;
  #accessSeconds: number;
  #previouslyConsented: readonly string[];
  #pageSize: number;
  #codes = new Map<string, Code>();
  #tokens = new Map<string, Token>();
  #refresh = new Map<string, Refresh>();
  #calendars = new Map<string, { meta: Obj; events: Map<string, Obj> }>();
  #seq = 0;
  #deltaEpoch = 0;
  #subscriptions = new Map<string, Subscription>();
  #pending: { url: string; value: Obj }[] = [];
  #faults: SimulatorFault[] = [];
  #throttles = 0;
  #server?: Server;

  constructor(options: GraphSimulatorOptions = {}) {
    this.clientId = options.clientId ?? "00000000-0000-0000-0000-00000000c11e";
    this.clientSecret = options.clientSecret ?? "sim~graph~secret";
    this.tenant = options.tenant ?? "common";
    this.account = options.account ?? "person@contoso.example";
    this.#accessSeconds = options.accessTokenSeconds ?? 3600;
    this.#previouslyConsented = options.previouslyConsented ?? [];
    this.#now = options.now ?? Date.now;
    this.#pageSize = options.pageSize ?? 50;
    if (options.validator) this.validator = options.validator;
    if (options.deliver) this.deliver = options.deliver;
    this.addCalendar("cal-default", { name: "Calendar", isDefaultCalendar: true });
  }

  // ── Test controls ──────────────────────────────────────────────────────────────────────────────

  addCalendar(id: string, meta: Obj = {}): void {
    this.#calendars.set(id, { meta: { id, name: id, color: "auto", isDefaultCalendar: false, canEdit: true, owner: { name: "Person", address: this.account }, ...meta }, events: new Map() });
  }

  get oauth() {
    return { authority: this.origin, tenant: this.tenant };
  }

  /** The person consents: answers the redirect's code and state. `grant` narrows the permissions (admin policy or the person). */
  consent(authorizationUrl: string, options: { grant?: readonly string[]; deny?: boolean } = {}): { code?: string; state: string; error?: string } {
    const url = new URL(authorizationUrl);
    const q = url.searchParams;
    const state = q.get("state") ?? "";
    if (!url.pathname.startsWith(`/${this.tenant}/oauth2/v2.0/authorize`)) throw new Error(`authorize path ${url.pathname} is not this tenant's`);
    if (q.get("client_id") !== this.clientId) throw new Error("unknown client_id");
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) throw new Error("authorization request must be code + PKCE S256");
    if (options.deny) return { state, error: "access_denied" };
    const requested = (q.get("scope") ?? "").split(" ").filter(Boolean);
    const scopes = options.grant ? requested.filter((scope) => scope === PERMISSION.offline || options.grant!.includes(scope)) : requested;
    const code = `M.code-${randomBytes(12).toString("hex")}`;
    this.#codes.set(code, { clientId: this.clientId, redirectUri: q.get("redirect_uri") ?? "", scopes, challenge: q.get("code_challenge")!, used: false, expiresAt: this.#now() + 600_000 });
    return { code, state };
  }

  expireAccessTokens(): void {
    for (const token of this.#tokens.values()) token.expiresAt = this.#now() - 1;
  }

  /** The person (or an administrator) removes the app's consent: refresh tokens and access tokens stop working. */
  revokeConsent(): void {
    for (const token of this.#tokens.values()) token.revoked = true;
    for (const refresh of this.#refresh.values()) refresh.revoked = true;
  }

  /** Every delta token issued so far is forgotten (Graph answers 410). */
  expireDeltaTokens(): void {
    this.#deltaEpoch += 1;
  }

  failNext(fault: SimulatorFault): void {
    this.#faults.push(fault);
  }

  /** The next `count` Graph requests are throttled (429, Retry-After: 1). */
  throttle(count: number): void {
    this.#throttles += count;
  }

  events(calendarId = "cal-default"): Obj[] {
    return [...(this.#calendars.get(calendarId)?.events.values() ?? [])].filter((e) => !e._deleted);
  }

  subscription(id: string): Subscription | undefined {
    return this.#subscriptions.get(id);
  }

  get subscriptions(): Subscription[] {
    return [...this.#subscriptions.values()];
  }

  count(predicate: (request: { method: string; path: string; status: number }) => boolean): number {
    return this.requests.filter(predicate).length;
  }

  /** Changes made outside the app (another client edits the calendar): notifications are queued as for any change. */
  externalChange(calendarId: string, change: { create?: Obj; update?: { id: string; fields: Obj }; delete?: string }): Obj | undefined {
    const calendar = this.#calendars.get(calendarId)!;
    if (change.create) return this.#create(calendarId, calendar, change.create);
    if (change.update) {
      const event = calendar.events.get(change.update.id)!;
      Object.assign(event, change.update.fields);
      this.#touch(event);
      this.#notify(calendarId, "updated", event.id);
      return event;
    }
    if (change.delete) {
      const event = calendar.events.get(change.delete)!;
      event._deleted = true;
      this.#touch(event);
      this.#notify(calendarId, "deleted", event.id);
    }
    return undefined;
  }

  /** Sends every queued notification, batched per URL (as Graph may). */
  async flushNotifications(): Promise<number> {
    const byUrl = new Map<string, Obj[]>();
    for (const item of this.#pending.splice(0)) byUrl.set(item.url, [...(byUrl.get(item.url) ?? []), item.value]);
    let sent = 0;
    for (const [url, value] of byUrl) {
      const body = JSON.stringify({ value });
      const status = this.deliver ? await this.deliver(url, body) : 0;
      this.deliveries.push({ url, body: { value }, status });
      sent += value.length;
    }
    return sent;
  }

  /** Loses every queued notification (what a receiver outage or Graph's own drop looks like). */
  dropPendingNotifications(): number {
    return this.#pending.splice(0).length;
  }

  /** Queues a lifecycle notification for a subscription. */
  lifecycle(subscriptionId: string, lifecycleEvent: "missed" | "reauthorizationRequired" | "subscriptionRemoved"): void {
    const subscription = this.#subscriptions.get(subscriptionId)!;
    if (lifecycleEvent === "subscriptionRemoved") subscription.removed = true;
    this.#pending.push({ url: subscription.lifecycleNotificationUrl ?? subscription.notificationUrl, value: { subscriptionId, subscriptionExpirationDateTime: new Date(subscription.expiration).toISOString(), lifecycleEvent, clientState: subscription.clientState, tenantId: "sim-tenant" } });
  }

  // ── Transport ──────────────────────────────────────────────────────────────────────────────────

  async listen(): Promise<string> {
    this.#server = createServer((req, res) => void this.#serve(req, res));
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
    const address = this.#server.address();
    this.origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    return this.origin;
  }

  async close(): Promise<void> {
    if (this.#server) await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers[name] = value;
    const answer = await this.fetch({ url: `${this.origin}${req.url}`, method: req.method, headers, body: Buffer.concat(chunks).toString("utf8") });
    const out: Record<string, string> = {};
    answer.headers.forEach((value, name) => (out[name] = value));
    res.writeHead(answer.status, out);
    res.end(await answer.text());
  }

  async fetch(request: SimulatorRequest): Promise<Response> {
    const url = new URL(request.url);
    const method = (request.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers ?? {})) headers[name.toLowerCase()] = value;
    const body = typeof request.body === "string" ? request.body : request.body ? Buffer.from(request.body).toString("utf8") : "";
    let response: Response;
    const fault = this.#faults.findIndex((f) => url.pathname.startsWith(f.path) && (!f.method || f.method === method));
    if (url.pathname.startsWith("/v1.0/") && this.#throttles > 0) {
      this.#throttles -= 1;
      response = error(429, "TooManyRequests", { "retry-after": "1" });
    } else if (fault >= 0) {
      const f = this.#faults.splice(fault, 1)[0]!;
      if (f.afterApply) await this.#route(url, method, headers, body);
      response = error(f.status, f.code ?? "ServiceUnavailable", f.retryAfter ? { "retry-after": f.retryAfter } : {});
    } else {
      response = await this.#route(url, method, headers, body);
    }
    this.requests.push({ method, path: url.pathname, status: response.status });
    return response;
  }

  async #route(url: URL, method: string, headers: Record<string, string>, body: string): Promise<Response> {
    const path = url.pathname;
    if (path === `/${this.tenant}/oauth2/v2.0/token` && method === "POST") return this.#token(new URLSearchParams(body));
    if (!path.startsWith("/v1.0/")) return error(404, "NotFound");

    const auth = /^Bearer (.+)$/.exec(headers.authorization ?? "");
    const token = auth ? this.#tokens.get(auth[1]!) : undefined;
    if (!token || token.revoked || token.expiresAt <= this.#now()) return error(401, "InvalidAuthenticationToken", { "www-authenticate": 'Bearer error="invalid_token"' });
    const can = (needed: readonly string[]) => needed.some((scope) => token.scopes.includes(scope));
    const BASIC = [PERMISSION.readBasic, PERMISSION.read, PERMISSION.readWrite];
    const READ = [PERMISSION.read, PERMISSION.readWrite];
    const WRITE = [PERMISSION.readWrite];
    let input: Obj = {};
    if (body) {
      try { input = JSON.parse(body) as Obj; } catch { return error(400, "BadRequest"); }
    }
    const pageSize = Number(/odata\.maxpagesize=(\d+)/.exec(headers.prefer ?? "")?.[1] ?? this.#pageSize);
    const rest = path.slice("/v1.0".length);

    if (rest === "/subscriptions" && method === "POST") return this.#subscribe(input, can(READ));
    const subscriptionMatch = /^\/subscriptions\/([^/]+)$/.exec(rest);
    if (subscriptionMatch) {
      const subscription = this.#subscriptions.get(decodeURIComponent(subscriptionMatch[1]!));
      if (!subscription || subscription.removed || subscription.expiration <= this.#now()) return error(404, "ResourceNotFound");
      if (method === "PATCH") {
        const expiration = Date.parse(input.expirationDateTime);
        if (!Number.isFinite(expiration) || expiration > this.#now() + MAX_SUBSCRIPTION_MINUTES * 60_000) return error(400, "ExtensionError");
        subscription.expiration = expiration;
        return json(200, this.#subscriptionView(subscription));
      }
      if (method === "DELETE") {
        this.#subscriptions.delete(subscription.id);
        return new Response(null, { status: 204 });
      }
      if (method === "GET") return json(200, this.#subscriptionView(subscription));
    }

    if (rest === "/me/calendars" && method === "GET") {
      if (!can(BASIC)) return error(403, "ErrorAccessDenied");
      return this.#page(url, [...this.#calendars.values()].map((c) => c.meta), Number(url.searchParams.get("$top") ?? pageSize));
    }
    if (rest === "/me/calendar/getSchedule" && method === "POST") {
      if (!can(BASIC)) return error(403, "ErrorAccessDenied");
      const from = Date.parse(`${input.startTime?.dateTime}Z`);
      const to = Date.parse(`${input.endTime?.dateTime}Z`);
      return json(200, {
        value: (input.schedules ?? []).map((address: string) => {
          if (address !== this.account) return { scheduleId: address, error: { message: "not found", responseCode: "ErrorMailRecipientNotFound" } };
          const busy = this.events("cal-default").filter((e) => !e.isCancelled && Date.parse(`${e.end.dateTime}Z`) > from && Date.parse(`${e.start.dateTime}Z`) < to);
          return { scheduleId: address, availabilityView: busy.length ? "2" : "0", scheduleItems: busy.map((e) => ({ status: e.showAs ?? "busy", start: e.start, end: e.end })) };
        })
      });
    }
    if (rest.startsWith("/me/events/")) {
      const id = decodeURIComponent(rest.slice("/me/events/".length));
      const found = this.#findEvent(id);
      if (!found || found.event._deleted) return error(404, "ErrorItemNotFound");
      const { calendarId, event } = found;
      if (method === "GET") return can(READ) ? json(200, view(event)) : error(403, "ErrorAccessDenied");
      if (!can(WRITE)) return error(403, "ErrorAccessDenied");
      if (method === "PATCH") {
        if (headers["if-match"] && headers["if-match"] !== event["@odata.etag"]) return error(412, "ErrorIrresolvableConflict");
        for (const key of ["subject", "body", "location", "start", "end", "isAllDay", "attendees", "recurrence"]) if (input[key] !== undefined) event[key] = key === "start" || key === "end" ? utc(input[key]) : input[key];
        this.#touch(event);
        this.#notify(calendarId, "updated", event.id);
        return json(200, view(event));
      }
      if (method === "DELETE") {
        event._deleted = true;
        this.#touch(event);
        this.#notify(calendarId, "deleted", event.id);
        return new Response(null, { status: 204 });
      }
      return error(405, "MethodNotAllowed");
    }

    const calendarMatch = /^\/me\/(?:calendar|calendars\/([^/]+))(\/.*)?$/.exec(rest);
    if (!calendarMatch) return error(404, "NotFound");
    const calendarId = calendarMatch[1] ? decodeURIComponent(calendarMatch[1]) : "cal-default";
    const calendar = this.#calendars.get(calendarId);
    if (!calendar) return error(404, "ErrorItemNotFound");
    const tail = calendarMatch[2] ?? "";
    if (tail === "" && method === "GET") return can(BASIC) ? json(200, calendar.meta) : error(403, "ErrorAccessDenied");
    if (tail === "/events" && method === "GET") {
      if (!can(READ)) return error(403, "ErrorAccessDenied");
      return this.#page(url, this.events(calendarId).map(view), Number(url.searchParams.get("$top") ?? pageSize));
    }
    if (tail === "/events" && method === "POST") {
      if (!can(WRITE)) return error(403, "ErrorAccessDenied");
      if (!input.start || !input.end || !input.subject) return error(400, "ErrorInvalidRequest");
      if (typeof input.transactionId === "string") {
        const existing = [...calendar.events.values()].find((e) => e.transactionId === input.transactionId && !e._deleted);
        if (existing) return json(201, view(existing));
      }
      return json(201, view(this.#create(calendarId, calendar, input)));
    }
    if (tail === "/calendarView" && method === "GET") {
      if (!can(READ)) return error(403, "ErrorAccessDenied");
      const window = { start: Date.parse(url.searchParams.get("startDateTime") ?? ""), end: Date.parse(url.searchParams.get("endDateTime") ?? "") };
      if (!Number.isFinite(window.start) || !Number.isFinite(window.end)) return error(400, "ErrorInvalidParameter");
      return this.#page(url, this.events(calendarId).filter((e) => inWindow(e, window)).map(view), Number(url.searchParams.get("$top") ?? pageSize));
    }
    if (tail === "/calendarView/delta" && method === "GET") {
      if (!can(READ)) return error(403, "ErrorAccessDenied");
      return this.#delta(url, calendarId, calendar, pageSize);
    }
    return error(404, "NotFound");
  }

  #delta(url: URL, calendarId: string, calendar: { events: Map<string, Obj> }, pageSize: number): Response {
    const q = url.searchParams;
    let state: { calendarId: string; start: number; end: number; since: number; offset: number; epoch: number; upTo: number };
    const token = q.get("$deltatoken") ?? q.get("$skiptoken");
    if (token) {
      try {
        state = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
      } catch {
        return error(400, "BadRequest");
      }
      if (state.epoch !== this.#deltaEpoch || state.calendarId !== calendarId) return error(410, "SyncStateNotFound");
      if (q.has("$deltatoken")) state = { ...state, since: state.upTo, offset: 0, upTo: this.#seq };
    } else {
      const start = Date.parse(q.get("startDateTime") ?? "");
      const end = Date.parse(q.get("endDateTime") ?? "");
      if (!Number.isFinite(start) || !Number.isFinite(end)) return error(400, "ErrorInvalidParameter");
      state = { calendarId, start, end, since: 0, offset: 0, epoch: this.#deltaEpoch, upTo: this.#seq };
    }
    const window = { start: state.start, end: state.end };
    const changed = [...calendar.events.values()]
      .filter((e) => e._seq > state.since && e._seq <= state.upTo && inWindow(e, window))
      .filter((e) => state.since > 0 || !e._deleted)
      .sort((a, b) => a._seq - b._seq);
    const page = changed.slice(state.offset, state.offset + pageSize);
    const value = page.map((e) => (e._deleted ? { "@odata.type": "#microsoft.graph.event", id: e.id, "@removed": { reason: "deleted" } } : view(e)));
    const base = `${this.linkOrigin}/v1.0/me/calendars/${encodeURIComponent(calendarId)}/calendarView/delta`;
    const next = (s: object) => Buffer.from(JSON.stringify(s)).toString("base64url");
    if (state.offset + pageSize < changed.length) return json(200, { value, "@odata.nextLink": `${base}?$skiptoken=${next({ ...state, offset: state.offset + pageSize })}` });
    return json(200, { value, "@odata.deltaLink": `${base}?$deltatoken=${next({ ...state, offset: 0 })}` });
  }

  async #subscribe(input: Obj, allowed: boolean): Promise<Response> {
    if (!allowed) return error(403, "ExtensionError");
    const match = /^me\/(?:events|calendars\/([^/]+)\/events)$/.exec(String(input.resource ?? ""));
    if (!match || input.changeType !== "created,updated,deleted") return error(400, "InvalidRequest");
    const calendarId = match[1] ?? "cal-default";
    if (!this.#calendars.has(calendarId)) return error(404, "ResourceNotFound");
    const expiration = Date.parse(input.expirationDateTime);
    if (!Number.isFinite(expiration) || expiration <= this.#now() || expiration > this.#now() + MAX_SUBSCRIPTION_MINUTES * 60_000) return error(400, "ExtensionError");
    if (typeof input.clientState !== "string" || input.clientState.length > 128) return error(400, "InvalidRequest");
    for (const target of [input.notificationUrl, input.lifecycleNotificationUrl].filter((u) => typeof u === "string")) {
      if (!String(target).startsWith("https://")) return error(400, "InvalidRequest");
      // Graph validates the endpoint before it creates the subscription: the endpoint must echo the token.
      const token = `Validation: ${randomBytes(9).toString("hex")} <&>`;
      const answer = this.validator ? await this.validator(target, token) : { status: 0, body: "" };
      if (answer.status !== 200 || answer.body !== token) return error(400, "ValidationError");
    }
    const subscription: Subscription = {
      id: `sub-${randomBytes(8).toString("hex")}`, resource: input.resource, calendarId, notificationUrl: input.notificationUrl,
      ...(input.lifecycleNotificationUrl ? { lifecycleNotificationUrl: input.lifecycleNotificationUrl } : {}), clientState: input.clientState, expiration, removed: false
    };
    this.#subscriptions.set(subscription.id, subscription);
    return json(201, this.#subscriptionView(subscription));
  }

  #subscriptionView(subscription: Subscription): Obj {
    return { id: subscription.id, resource: subscription.resource, changeType: "created,updated,deleted", notificationUrl: subscription.notificationUrl, expirationDateTime: new Date(subscription.expiration).toISOString() };
  }

  #create(calendarId: string, calendar: { events: Map<string, Obj> }, input: Obj): Obj {
    const at = new Date(this.#now()).toISOString();
    const id = `AAMk${randomBytes(12).toString("base64url")}`;
    const event: Obj = {
      id, subject: input.subject, body: input.body ?? { contentType: "text", content: "" }, location: input.location ?? { displayName: "" },
      start: utc(input.start), end: utc(input.end), originalStartTimeZone: input.start.timeZone, originalEndTimeZone: input.end.timeZone,
      isAllDay: input.isAllDay === true, isCancelled: false, showAs: "busy", type: input.recurrence ? "seriesMaster" : "singleInstance", seriesMasterId: null,
      recurrence: input.recurrence ?? null, organizer: { emailAddress: { name: "Person", address: this.account } },
      attendees: (input.attendees ?? []).map((a: Obj) => ({ ...a, status: { response: "none", time: "0001-01-01T00:00:00Z" } })),
      webLink: `https://outlook.example/calendar/item/${id}`, createdDateTime: at, lastModifiedDateTime: at, iCalUId: `ical-${id}`, transactionId: input.transactionId ?? null
    };
    this.#touch(event);
    calendar.events.set(id, event);
    this.#notify(calendarId, "created", id);
    return event;
  }

  #findEvent(id: string): { calendarId: string; event: Obj } | undefined {
    for (const [calendarId, calendar] of this.#calendars) {
      const event = calendar.events.get(id);
      if (event) return { calendarId, event };
    }
    return undefined;
  }

  #touch(event: Obj): void {
    event._seq = ++this.#seq;
    event.changeKey = `ck${event._seq}`;
    event["@odata.etag"] = `W/"ck${event._seq}"`;
    event.lastModifiedDateTime = new Date(this.#now()).toISOString();
  }

  #notify(calendarId: string, changeType: string, eventId: string): void {
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.removed || subscription.expiration <= this.#now() || subscription.calendarId !== calendarId) continue;
      this.#pending.push({
        url: subscription.notificationUrl,
        value: { subscriptionId: subscription.id, subscriptionExpirationDateTime: new Date(subscription.expiration).toISOString(), changeType, resource: `Users/sim/Events/${eventId}`, resourceData: { "@odata.type": "#Microsoft.Graph.Event", id: eventId }, clientState: subscription.clientState, tenantId: "sim-tenant" }
      });
    }
  }

  #page(url: URL, items: Obj[], top: number): Response {
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const page = items.slice(skip, skip + top);
    const more = skip + top < items.length;
    const next = new URL(`${this.linkOrigin}${url.pathname}${url.search}`);
    next.searchParams.set("$skip", String(skip + top));
    return json(200, { value: page, ...(more ? { "@odata.nextLink": next.toString() } : {}) });
  }

  #token(form: URLSearchParams): Response {
    if (form.get("client_id") !== this.clientId || form.get("client_secret") !== this.clientSecret) return json(401, { error: "invalid_client" });
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = this.#codes.get(form.get("code") ?? "");
      if (!code || code.used || code.expiresAt <= this.#now() || code.redirectUri !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
      code.used = true;
      if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== code.challenge) return json(400, { error: "invalid_grant" });
      return json(200, this.#issue(code.scopes));
    }
    if (grant === "refresh_token") {
      const presented = form.get("refresh_token") ?? "";
      const refresh = this.#refresh.get(presented);
      if (!refresh || refresh.revoked) return json(400, { error: "invalid_grant", error_codes: [70000] });
      // Rotation: the presented refresh token is spent.
      refresh.revoked = true;
      return json(200, this.#issue(refresh.scopes));
    }
    return json(400, { error: "unsupported_grant_type" });
  }

  #issue(scopes: string[]): Obj {
    const access = `eyJ.sim-${randomBytes(16).toString("hex")}`;
    const permissions = scopes.filter((scope) => scope !== PERMISSION.offline && scope !== "openid" && scope !== "profile");
    const reported = [...new Set([...permissions, ...this.#previouslyConsented])];
    this.#tokens.set(access, { scopes: reported, expiresAt: this.#now() + this.#accessSeconds * 1000, revoked: false });
    const out: Obj = { token_type: "Bearer", scope: reported.join(" "), expires_in: this.#accessSeconds, ext_expires_in: this.#accessSeconds, access_token: access };
    if (scopes.includes(PERMISSION.offline)) {
      const refresh = `0.sim-rt-${randomBytes(16).toString("hex")}`;
      this.#refresh.set(refresh, { scopes, revoked: false });
      out.refresh_token = refresh;
    }
    return out;
  }
}

function utc(value: Obj): Obj {
  // Store as Graph answers under `Prefer: outlook.timezone="UTC"` (inputs in tests are UTC).
  return { dateTime: String(value.dateTime).replace(/Z$/, "").replace(/(\.\d+)?$/, ".0000000"), timeZone: "UTC" };
}

function inWindow(event: Obj, window: { start: number; end: number }): boolean {
  const start = Date.parse(`${String(event.start?.dateTime).slice(0, 19)}Z`);
  const end = Date.parse(`${String(event.end?.dateTime).slice(0, 19)}Z`);
  return end > window.start && start < window.end;
}

function view(event: Obj): Obj {
  const out: Obj = {};
  for (const [key, value] of Object.entries(event)) if (!key.startsWith("_")) out[key] = value;
  return JSON.parse(JSON.stringify(out)) as Obj;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function error(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message: code } }, headers);
}
