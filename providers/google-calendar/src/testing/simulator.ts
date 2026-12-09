/**
 * A deterministic stand-in for Google (OAuth 2.0 + Calendar API v3 subset), for tests and local development.
 *
 * It is a simulator, not Google: it implements the behavior this provider depends on, as documented by Google, and
 * every test that uses it proves behavior against the simulator only. What it models:
 *
 *   OAuth   authorization codes bound to client, redirect URI, scopes and a PKCE S256 challenge (single use);
 *           client_secret_post client authentication; refresh tokens only with access_type=offline; refresh grants
 *           that do not rotate the refresh token (Google's default); RFC 7009-style revocation (/revoke, token=…);
 *           a person can grant fewer scopes than requested (Google's granular consent).
 *   API     Bearer access tokens with expiry and scopes (401 expired/revoked, 403 insufficientPermissions);
 *           client-chosen event ids (base32hex, 5-1024) with 409 on duplicates; If-Match (412); deleted events kept
 *           as cancelled for incremental sync; sync tokens that can be invalidated (410); freeBusy; watch/stop.
 *   Faults  `failNext(path, status)` answers an error, optionally after applying the request (a lost answer).
 *
 * Over HTTP after `listen()` (loopback), or in process with `fetch(request)`.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

type Obj = Record<string, any>;

export const READONLY = "https://www.googleapis.com/auth/calendar.readonly";
export const EVENTS = "https://www.googleapis.com/auth/calendar.events";

export interface SimulatorRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export interface SimulatorFault {
  /** Path prefix under the origin, e.g. `/calendar/v3/calendars/primary/events`. */
  readonly path: string;
  readonly method?: string;
  readonly status: number;
  /** Google's `error.errors[0].reason`. */
  readonly reason?: string;
  /** Apply the request first, then answer the error (the answer was lost after Google acted). */
  readonly afterApply?: boolean;
  readonly retryAfter?: string;
}

interface Code { clientId: string; redirectUri: string; scopes: string[]; challenge: string; offline: boolean; used: boolean; expiresAt: number }
interface Token { scopes: string[]; expiresAt: number; revoked: boolean; refresh?: string }
interface Refresh { scopes: string[]; revoked: boolean }
interface Channel { id: string; resourceId: string; calendarId: string; token: string; address: string; expiration: number; stopped: boolean }

const BASE32HEX_ID = /^[a-v0-9]{5,1024}$/;

export interface GoogleSimulatorOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  /** Access token lifetime in seconds. Default 3600. */
  readonly accessTokenSeconds?: number;
  /** The account's primary calendar id (its email). */
  readonly account?: string;
  /** The host's clock. Default: Date.now. */
  readonly now?: () => number;
}

export class GoogleSimulator {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly account: string;
  /** Every request, in order (authorization headers redacted). */
  readonly requests: { method: string; path: string; status: number }[] = [];
  origin = "http://127.0.0.1:0";

  #now: () => number;
  #accessSeconds: number;
  #codes = new Map<string, Code>();
  #tokens = new Map<string, Token>();
  #refresh = new Map<string, Refresh>();
  #calendars = new Map<string, { meta: Obj; events: Map<string, Obj> }>();
  #seq = 0;
  #syncEpoch = 0;
  #channels = new Map<string, Channel>();
  #faults: SimulatorFault[] = [];
  #server?: Server;

  constructor(options: GoogleSimulatorOptions = {}) {
    this.clientId = options.clientId ?? "sim-client.apps.googleusercontent.com";
    this.clientSecret = options.clientSecret ?? "sim-client-secret";
    this.account = options.account ?? "person@example.com";
    this.#accessSeconds = options.accessTokenSeconds ?? 3600;
    this.#now = options.now ?? Date.now;
    this.addCalendar(this.account, { summary: this.account, primary: true, accessRole: "owner", timeZone: "UTC" });
  }

  // ── Test controls ──────────────────────────────────────────────────────────────────────────────

  addCalendar(id: string, meta: Obj = {}): void {
    this.#calendars.set(id, { meta: { id, summary: id, accessRole: "owner", ...meta }, events: new Map() });
  }

  /** The OAuth endpoints, for `createGoogleCalendarProvider({ oauth })`. */
  get oauth() {
    return { authorizeUrl: `${this.origin}/o/oauth2/v2/auth`, tokenUrl: `${this.origin}/token`, revokeUrl: `${this.origin}/revoke` };
  }

  /**
   * A person consents on the authorization page: answers the redirect's `code` and `state`. `grant` narrows the
   * scopes the person ticks (Google's granular consent); default: all requested.
   */
  consent(authorizationUrl: string, options: { grant?: readonly string[]; deny?: boolean } = {}): { code?: string; state: string; error?: string } {
    const url = new URL(authorizationUrl);
    const q = url.searchParams;
    const state = q.get("state") ?? "";
    if (q.get("client_id") !== this.clientId) throw new Error("unknown client_id");
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) throw new Error("authorization request must be code + PKCE S256");
    if (options.deny) return { state, error: "access_denied" };
    const requested = (q.get("scope") ?? "").split(" ").filter(Boolean);
    const scopes = options.grant ? requested.filter((scope) => options.grant!.includes(scope)) : requested;
    const code = `code-${randomBytes(12).toString("hex")}`;
    this.#codes.set(code, { clientId: this.clientId, redirectUri: q.get("redirect_uri") ?? "", scopes, challenge: q.get("code_challenge")!, offline: q.get("access_type") === "offline", used: false, expiresAt: this.#now() + 600_000 });
    return { code, state };
  }

  /** Makes every access token expire now (a renewal is then needed). */
  expireAccessTokens(): void {
    for (const token of this.#tokens.values()) token.expiresAt = this.#now() - 1;
  }

  /** The person removes the app's access in their Google account: every token and refresh token stops working. */
  revokeAllGrants(): void {
    for (const token of this.#tokens.values()) token.revoked = true;
    for (const refresh of this.#refresh.values()) refresh.revoked = true;
  }

  /** Invalidates every sync token issued so far (Google answers 410: do a full sync). */
  expireSyncTokens(): void {
    this.#syncEpoch += 1;
  }

  failNext(fault: SimulatorFault): void {
    this.#faults.push(fault);
  }

  events(calendarId: string): Obj[] {
    return [...(this.#calendars.get(calendarId)?.events.values() ?? [])];
  }

  channel(id: string): Channel | undefined {
    return this.#channels.get(id);
  }

  count(predicate: (request: { method: string; path: string; status: number }) => boolean): number {
    return this.requests.filter(predicate).length;
  }

  /** The headers Google would send to a channel's address (for tests of the push verifier). */
  notification(channelId: string, resourceState: "sync" | "exists" | "not_exists", messageNumber: number): Record<string, string> {
    const channel = this.#channels.get(channelId);
    if (!channel) throw new Error(`no channel ${channelId}`);
    return {
      "x-goog-channel-id": channel.id,
      "x-goog-channel-token": channel.token,
      "x-goog-channel-expiration": new Date(channel.expiration).toUTCString(),
      "x-goog-resource-state": resourceState,
      "x-goog-resource-id": channel.resourceId,
      "x-goog-resource-uri": `${this.origin}/calendar/v3/calendars/${encodeURIComponent(channel.calendarId)}/events?alt=json`,
      "x-goog-message-number": String(messageNumber)
    };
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

  /** Answers one request in process. */
  async fetch(request: SimulatorRequest): Promise<Response> {
    const url = new URL(request.url);
    const method = (request.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers ?? {})) headers[name.toLowerCase()] = value;
    const body = typeof request.body === "string" ? request.body : request.body ? Buffer.from(request.body).toString("utf8") : "";
    const fault = this.#faults.findIndex((f) => url.pathname.startsWith(f.path) && (!f.method || f.method === method));
    let response: Response;
    if (fault >= 0) {
      const f = this.#faults.splice(fault, 1)[0]!;
      if (f.afterApply) await this.#route(url, method, headers, body);
      response = json(f.status, { error: { code: f.status, message: "simulated", errors: [{ reason: f.reason ?? "backendError" }] } }, f.retryAfter ? { "retry-after": f.retryAfter } : {});
    } else {
      response = await this.#route(url, method, headers, body);
    }
    this.requests.push({ method, path: url.pathname, status: response.status });
    return response;
  }

  async #route(url: URL, method: string, headers: Record<string, string>, body: string): Promise<Response> {
    const path = url.pathname;
    if (path === "/token" && method === "POST") return this.#token(new URLSearchParams(body));
    if (path === "/revoke" && method === "POST") return this.#revoke(new URLSearchParams(body));
    if (!path.startsWith("/calendar/v3/")) return json(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });

    const auth = /^Bearer (.+)$/.exec(headers.authorization ?? "");
    const token = auth ? this.#tokens.get(auth[1]!) : undefined;
    if (!token || token.revoked || token.expiresAt <= this.#now()) return error(401, "authError");
    const can = (needed: readonly string[]) => needed.some((scope) => token.scopes.includes(scope));
    const read = can([READONLY, EVENTS]);
    const write = can([EVENTS]);
    let input: Obj = {};
    if (body) {
      try {
        input = JSON.parse(body) as Obj;
      } catch {
        return error(400, "parseError");
      }
    }
    const rest = path.slice("/calendar/v3".length).split("/").map(decodeURIComponent);
    // ["", "users", "me", "calendarList"]
    if (rest[1] === "users" && rest[3] === "calendarList" && method === "GET") {
      if (!can([READONLY])) return error(403, "insufficientPermissions");
      return json(200, { kind: "calendar#calendarList", items: [...this.#calendars.values()].map((c) => c.meta) });
    }
    if (rest[1] === "freeBusy" && method === "POST") {
      if (!can([READONLY])) return error(403, "insufficientPermissions");
      const from = Date.parse(input.timeMin);
      const to = Date.parse(input.timeMax);
      const calendars: Obj = {};
      for (const item of input.items ?? []) {
        const calendar = this.#calendar(item.id);
        if (!calendar) {
          calendars[item.id] = { busy: [], errors: [{ domain: "global", reason: "notFound" }] };
          continue;
        }
        calendars[item.id] = {
          busy: [...calendar.events.values()]
            .filter((e) => e.status !== "cancelled" && e.start?.dateTime && Date.parse(e.end.dateTime) > from && Date.parse(e.start.dateTime) < to)
            .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }))
        };
      }
      return json(200, { kind: "calendar#freeBusy", timeMin: input.timeMin, timeMax: input.timeMax, calendars });
    }
    if (rest[1] === "channels" && rest[2] === "stop" && method === "POST") {
      const channel = this.#channels.get(input.id);
      if (!channel || channel.resourceId !== input.resourceId) return error(404, "notFound");
      channel.stopped = true;
      return new Response(null, { status: 204 });
    }
    if (rest[1] !== "calendars" || !rest[2]) return error(404, "notFound");
    const calendarId = rest[2];
    const calendar = this.#calendar(calendarId);
    if (!calendar) return error(404, "notFound");
    if (rest[3] !== "events") return error(404, "notFound");
    const eventId = rest[4];

    if (eventId === "watch" && method === "POST") {
      if (!read) return error(403, "insufficientPermissions");
      if (typeof input.id !== "string" || !/^[A-Za-z0-9\-_+/=]{1,64}$/.test(input.id) || input.type !== "web_hook" || !String(input.address).startsWith("https://")) return error(400, "invalid");
      if (this.#channels.has(input.id)) return error(400, "channelIdNotUnique");
      const ttl = Math.min(Number(input.params?.ttl ?? 604_800), 2_592_000);
      const channel: Channel = { id: input.id, resourceId: `res-${createHash("sha256").update(calendarId).digest("hex").slice(0, 16)}`, calendarId, token: String(input.token ?? ""), address: input.address, expiration: this.#now() + ttl * 1000, stopped: false };
      this.#channels.set(channel.id, channel);
      return json(200, { kind: "api#channel", id: channel.id, resourceId: channel.resourceId, resourceUri: `${this.origin}/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, token: channel.token, expiration: String(channel.expiration) });
    }

    if (eventId === undefined) {
      if (method === "GET") {
        if (!read) return error(403, "insufficientPermissions");
        const q = url.searchParams;
        const syncToken = q.get("syncToken");
        let items = [...calendar.events.values()];
        if (syncToken) {
          const parsed = /^st-(\d+)-(\d+)$/.exec(syncToken);
          if (!parsed || Number(parsed[1]) !== this.#syncEpoch) return error(410, "fullSyncRequired");
          const since = Number(parsed[2]);
          items = items.filter((e) => e._seq > since);
        } else {
          if (q.get("showDeleted") !== "true") items = items.filter((e) => e.status !== "cancelled");
          const timeMin = q.get("timeMin");
          const timeMax = q.get("timeMax");
          if (timeMin) items = items.filter((e) => !e.end?.dateTime || Date.parse(e.end.dateTime) > Date.parse(timeMin));
          if (timeMax) items = items.filter((e) => !e.start?.dateTime || Date.parse(e.start.dateTime) < Date.parse(timeMax));
          const text = q.get("q");
          if (text) items = items.filter((e) => String(e.summary ?? "").includes(text));
        }
        const max = Number(q.get("maxResults") ?? 250);
        const offset = Number(q.get("pageToken")?.replace(/^p-/, "") ?? 0);
        const page = items.slice(offset, offset + max);
        const more = offset + max < items.length;
        return json(200, { kind: "calendar#events", items: page.map(view), ...(more ? { nextPageToken: `p-${offset + max}` } : { nextSyncToken: `st-${this.#syncEpoch}-${this.#seq}` }) });
      }
      if (method === "POST") {
        if (!write) return error(403, "insufficientPermissions");
        if (!input.start || !input.end) return error(400, "required");
        const id = typeof input.id === "string" ? input.id : `ev${randomBytes(10).toString("hex")}`;
        if (!BASE32HEX_ID.test(id)) return error(400, "invalid");
        if (calendar.events.has(id)) return error(409, "duplicate");
        const at = new Date(this.#now()).toISOString();
        const event: Obj = { kind: "calendar#event", id, status: "confirmed", summary: input.summary, description: input.description, location: input.location, start: input.start, end: input.end, attendees: input.attendees, recurrence: input.recurrence, iCalUID: `${id}@google.example`, organizer: { email: this.account }, created: at, updated: at, htmlLink: `https://calendar.example/event?eid=${id}` };
        this.#touch(event);
        calendar.events.set(id, event);
        return json(200, view(event));
      }
      return error(405, "methodNotAllowed");
    }

    const event = calendar.events.get(eventId);
    if (method === "GET") {
      if (!read) return error(403, "insufficientPermissions");
      if (!event) return error(404, "notFound");
      return json(200, view(event));
    }
    if (method === "PATCH") {
      if (!write) return error(403, "insufficientPermissions");
      if (!event) return error(404, "notFound");
      if (event.status === "cancelled") return error(410, "deleted");
      if (headers["if-match"] && headers["if-match"] !== event.etag) return error(412, "conditionNotMet");
      for (const key of ["summary", "description", "location", "start", "end", "attendees"]) if (input[key] !== undefined) event[key] = input[key];
      event.updated = new Date(this.#now()).toISOString();
      this.#touch(event);
      return json(200, view(event));
    }
    if (method === "DELETE") {
      if (!write) return error(403, "insufficientPermissions");
      if (!event) return error(404, "notFound");
      if (event.status === "cancelled") return error(410, "deleted");
      event.status = "cancelled";
      this.#touch(event);
      return new Response(null, { status: 204 });
    }
    return error(405, "methodNotAllowed");
  }

  #calendar(id: string) {
    return this.#calendars.get(id === "primary" ? this.account : id);
  }

  #touch(event: Obj): void {
    event._seq = ++this.#seq;
    event.etag = `"${event._seq}"`;
    event.updated = new Date(this.#now()).toISOString();
  }

  #token(form: URLSearchParams): Response {
    if (form.get("client_id") !== this.clientId || form.get("client_secret") !== this.clientSecret) return json(401, { error: "invalid_client" });
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = this.#codes.get(form.get("code") ?? "");
      if (!code || code.used || code.expiresAt <= this.#now() || code.redirectUri !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
      code.used = true;
      const verifier = form.get("code_verifier") ?? "";
      if (createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return json(400, { error: "invalid_grant" });
      const refresh = code.offline ? `1//rt-${randomBytes(16).toString("hex")}` : undefined;
      if (refresh) this.#refresh.set(refresh, { scopes: code.scopes, revoked: false });
      return json(200, { ...this.#issue(code.scopes, refresh), ...(refresh ? { refresh_token: refresh } : {}) });
    }
    if (grant === "refresh_token") {
      const refresh = this.#refresh.get(form.get("refresh_token") ?? "");
      if (!refresh || refresh.revoked) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      return json(200, this.#issue(refresh.scopes, form.get("refresh_token")!));
    }
    return json(400, { error: "unsupported_grant_type" });
  }

  #issue(scopes: string[], refresh?: string): Obj {
    const access = `ya29.sim-${randomBytes(16).toString("hex")}`;
    this.#tokens.set(access, { scopes, expiresAt: this.#now() + this.#accessSeconds * 1000, revoked: false, ...(refresh ? { refresh } : {}) });
    return { access_token: access, token_type: "Bearer", expires_in: this.#accessSeconds, scope: scopes.join(" ") };
  }

  #revoke(form: URLSearchParams): Response {
    const value = form.get("token") ?? "";
    const access = this.#tokens.get(value);
    const refresh = this.#refresh.get(value) ? value : access?.refresh;
    if (!access && !refresh) return json(400, { error: "invalid_token" });
    // Google: revoking either token revokes the grant (the refresh token and every access token from it).
    if (refresh) {
      this.#refresh.get(refresh)!.revoked = true;
      for (const token of this.#tokens.values()) if (token.refresh === refresh) token.revoked = true;
    }
    if (access) access.revoked = true;
    return new Response(null, { status: 200 });
  }
}

function view(event: Obj): Obj {
  const { _seq, ...rest } = event;
  return JSON.parse(JSON.stringify(rest)) as Obj;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function error(status: number, reason: string): Response {
  return json(status, { error: { code: status, message: reason, errors: [{ domain: "global", reason }] } });
}
