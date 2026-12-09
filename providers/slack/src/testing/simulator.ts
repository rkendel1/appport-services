/**
 * A deterministic stand-in for Slack (OAuth v2, a Web API subset, the Events API and interactivity), for tests and local
 * development. It is a simulator, not Slack: every test that uses it proves behavior against the simulator only. What it
 * models, from Slack's documentation:
 *
 *   OAuth    /oauth/v2/authorize + /api/oauth.v2.access: bot scopes (`scope`) and user scopes (`user_scope`),
 *            comma-separated; codes bound to client and redirect URI, single use, short-lived; answers HTTP 200 with
 *            `ok: false` for every failure; `token_type` bot / user; the reported scopes are everything granted to the
 *            bot (or person) in that workspace so far, not only this request's (Slack's cumulative grants); a reinstall
 *            without rotation reissues the bot token the workspace already has. Optional token rotation: `expires_in`,
 *            `refresh_token`, refresh grants that rotate both tokens. `auth.revoke`. Uninstall (`uninstall`).
 *   Web API  POST /api/<method> with a Bearer token, form or JSON arguments; HTTP 200 + `ok:false` errors
 *            (`not_authed`, `invalid_auth`, `token_revoked`, `token_expired`, `missing_scope` with `needed`,
 *            `not_allowed_token_type`, `not_in_channel`, `channel_not_found`, `message_not_found`, `cant_update_message`, ...);
 *            HTTP 429 + Retry-After; per-method scopes; bots read and post only where they are members; cursor paging.
 *   Events   event_callback deliveries signed v0 (HMAC-SHA256 over "v0:<ts>:<body>") with X-Slack-Request-Timestamp,
 *            event ids, `authorizations`, retries with X-Slack-Retry-Num (same event id), url_verification, interactions
 *            (form `payload=`), app_uninstalled and tokens_revoked.
 *   Faults   `failNext` (an error, optionally after applying: a lost answer), `throttle` (429 + Retry-After).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { slackSignature } from "../webhooks.js";

type Obj = Record<string, any>;

export interface SimulatorRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export interface SimulatorFault {
  /** A Web API method name, e.g. `chat.postMessage`, or `oauth.v2.access`. */
  readonly method: string;
  /** HTTP status (default 200 with `ok:false`). */
  readonly status?: number;
  /** The Slack error code (default `internal_error`). */
  readonly error?: string;
  /** Apply the request, then fail: the caller never learns the outcome. */
  readonly afterApply?: boolean;
  readonly retryAfter?: string;
}

/** Sends a signed request to the app's Request URL; answers the app's HTTP status and body. */
export type Deliver = (request: { readonly url: string; readonly headers: Record<string, string>; readonly body: string }) => Promise<{ status: number; body?: string; contentType?: string }>;

export interface SlackSimulatorOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly signingSecret?: string;
  readonly appId?: string;
  /** Token rotation enabled for the app: tokens expire and come with refresh tokens. */
  readonly tokenRotation?: boolean;
  /** Access token lifetime with rotation. Default 43200 (Slack's 12 hours). */
  readonly accessTokenSeconds?: number;
  readonly now?: () => number;
  readonly deliver?: Deliver;
  /** The app's Events API Request URL. */
  readonly eventsUrl?: string;
  /** The app's interactivity Request URL. Default `eventsUrl`. */
  readonly interactionsUrl?: string;
  readonly pageSize?: number;
}

interface Workspace { id: string; name: string; domain: string; botUserId: string; botId: string; installed: boolean; botScopes: Set<string>; users: Map<string, Obj>; channels: Map<string, Channel> }
interface Channel { id: string; name: string; isPrivate: boolean; isIm: boolean; isMpim: boolean; isArchived: boolean; members: Set<string>; messages: Obj[]; created: number; topic: string; purpose: string }
interface Token { value: string; kind: "bot" | "user"; team: string; user: string; scopes: Set<string>; expiresAt: number | null; revoked: boolean }
interface Code { team: string; user: string; clientId: string; redirectUri: string; botScopes: string[]; userScopes: string[]; expiresAt: number; used: boolean }

const ok = (body: Obj, headers: Record<string, string> = {}) => new Response(JSON.stringify({ ok: true, ...body }), { status: 200, headers: { "content-type": "application/json", ...headers } });
const fail = (error: string, extra: Obj = {}, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify({ ok: false, error, ...extra }), { status, headers: { "content-type": "application/json", ...headers } });

/** Which scopes (any of) a Web API method needs, by token kind. */
const METHOD_SCOPES: Record<string, { bot?: readonly string[] | null; user?: readonly string[] | null }> = {
  "auth.test": { bot: [], user: [] },
  "auth.revoke": { bot: [], user: [] },
  "team.info": { bot: ["team:read"], user: ["team:read"] },
  "conversations.list": { bot: [], user: [] },
  "conversations.info": { bot: ["channels:read", "groups:read", "im:read", "mpim:read"], user: ["channels:read", "groups:read", "im:read", "mpim:read"] },
  "conversations.members": { bot: ["channels:read", "groups:read", "im:read", "mpim:read"], user: ["channels:read", "groups:read", "im:read", "mpim:read"] },
  "conversations.join": { bot: ["channels:join"], user: ["channels:write"] },
  "conversations.history": { bot: ["channels:history", "groups:history", "im:history", "mpim:history"], user: ["channels:history", "groups:history", "im:history", "mpim:history"] },
  "conversations.replies": { bot: ["channels:history", "groups:history", "im:history", "mpim:history"], user: ["channels:history", "groups:history", "im:history", "mpim:history"] },
  "chat.postMessage": { bot: ["chat:write"], user: ["chat:write"] },
  "chat.update": { bot: ["chat:write"], user: ["chat:write"] },
  "chat.delete": { bot: ["chat:write"], user: ["chat:write"] },
  "search.messages": { bot: null, user: ["search:read"] },
  "users.info": { bot: ["users:read"], user: ["users:read"] },
  "users.lookupByEmail": { bot: ["users:read.email"], user: ["users:read.email"] },
  "users.profile.get": { bot: ["users.profile:read"], user: ["users.profile:read"] }
};
const TYPE_SCOPE: Record<string, string> = { public_channel: "channels:read", private_channel: "groups:read", im: "im:read", mpim: "mpim:read" };

export class SlackSimulator {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly appId: string;
  origin = "https://slack.com";
  /** Every Web API and OAuth request, in order. */
  readonly requests: { method: string; status: number; error?: string; token?: "bot" | "user" }[] = [];
  /** Every signed request sent to the app, with its answer. */
  readonly deliveries: { kind: "event" | "interaction" | "url_verification"; eventId?: string; type: string; status: number; body?: string; retryNum?: number }[] = [];
  #signingSecret: string;
  readonly #now: () => number;
  readonly #rotation: boolean;
  readonly #accessSeconds: number;
  readonly #pageSize: number;
  #deliver?: Deliver;
  eventsUrl?: string;
  interactionsUrl?: string;
  readonly #workspaces = new Map<string, Workspace>();
  readonly #tokens = new Map<string, Token>();
  readonly #refresh = new Map<string, { token: string }>();
  readonly #codes = new Map<string, Code>();
  readonly #userScopes = new Map<string, Set<string>>();
  readonly #faults: SimulatorFault[] = [];
  #throttles = 0;
  #seq = 0;
  #pending: { body: Obj; eventId: string; type: string }[] = [];
  readonly #sent = new Map<string, Obj>();
  /** Event types the app subscribes to (Slack's event subscriptions). Default: all the simulator emits. */
  subscriptions: Set<string> | null = null;

  constructor(options: SlackSimulatorOptions = {}) {
    this.clientId = options.clientId ?? "1111.2222";
    this.clientSecret = options.clientSecret ?? "sim-client-secret";
    this.#signingSecret = options.signingSecret ?? "sim-signing-secret";
    this.appId = options.appId ?? "A0SIMAPP";
    this.#now = options.now ?? Date.now;
    this.#rotation = options.tokenRotation ?? false;
    this.#accessSeconds = options.accessTokenSeconds ?? 43_200;
    this.#pageSize = options.pageSize ?? 100;
    this.#deliver = options.deliver;
    this.eventsUrl = options.eventsUrl;
    this.interactionsUrl = options.interactionsUrl;
  }

  // ── Setup ────────────────────────────────────────────────────────────────────────────────────────

  /** A workspace with its bot user (the app is not installed until someone consents). */
  addWorkspace(id: string, meta: { name?: string; domain?: string } = {}): void {
    if (!/^T[A-Z0-9]+$/.test(id)) throw new TypeError("workspace ids start with T");
    this.#workspaces.set(id, {
      id, name: meta.name ?? `Workspace ${id}`, domain: meta.domain ?? id.toLowerCase(), botUserId: `U${id.slice(1)}BOT`, botId: `B${id.slice(1)}`,
      installed: false, botScopes: new Set(), users: new Map(), channels: new Map()
    });
  }

  addUser(team: string, id: string, meta: { name?: string; email?: string; isAdmin?: boolean; title?: string } = {}): void {
    this.#ws(team).users.set(id, { id, team_id: team, name: meta.name ?? id.toLowerCase(), real_name: meta.name ?? id, is_admin: meta.isAdmin === true, is_bot: false, deleted: false, tz: "Europe/Amsterdam", profile: { real_name: meta.name ?? id, display_name: meta.name ?? id, email: meta.email ?? `${id.toLowerCase()}@example.test`, title: meta.title ?? "" } });
  }

  addChannel(team: string, id: string, meta: { name?: string; isPrivate?: boolean; members?: readonly string[]; bot?: boolean } = {}): void {
    const ws = this.#ws(team);
    const members = new Set(meta.members ?? []);
    if (meta.bot) members.add(ws.botUserId);
    ws.channels.set(id, { id, name: meta.name ?? id.toLowerCase(), isPrivate: meta.isPrivate === true, isIm: false, isMpim: false, isArchived: false, members, messages: [], created: Math.floor(this.#now() / 1000), topic: "", purpose: "" });
  }

  /** Someone (not the app) posts a message: Slack delivers a `message` event to a subscribed app. */
  externalMessage(team: string, channel: string, user: string, text: string, options: { threadTs?: string } = {}): Obj {
    const message = this.#post(team, channel, { type: "message", user, text, ...(options.threadTs ? { thread_ts: options.threadTs } : {}) });
    this.#emit(team, { type: "message", channel, user, text, ts: message.ts, ...(options.threadTs ? { thread_ts: options.threadTs } : {}), channel_type: this.#ws(team).channels.get(channel)!.isPrivate ? "group" : "channel" });
    return message;
  }

  /** A channel created in the workspace (channel_created). */
  externalChannel(team: string, id: string, name: string, creator: string): void {
    this.addChannel(team, id, { name, members: [creator] });
    this.#emit(team, { type: "channel_created", channel: { id, name, created: Math.floor(this.#now() / 1000), creator } });
  }

  /** A profile change (user_change). */
  externalUserChange(team: string, user: string, changes: { title?: string; name?: string }): void {
    const u = this.#ws(team).users.get(user)!;
    if (changes.title !== undefined) u.profile.title = changes.title;
    if (changes.name !== undefined) { u.real_name = changes.name; u.profile.real_name = changes.name; }
    this.#emit(team, { type: "user_change", user: { id: user, team_id: team, name: u.name, profile: { title: u.profile.title } } });
  }

  /** Any event, as Slack would send it (for event types the simulator does not otherwise produce). */
  emit(team: string, event: Obj): string {
    return this.#emit(team, event);
  }

  configureDelivery(deliver: Deliver, eventsUrl: string, interactionsUrl = eventsUrl): void {
    this.#deliver = deliver;
    this.eventsUrl = eventsUrl;
    this.interactionsUrl = interactionsUrl;
  }

  /** The app's signing secret is regenerated in its settings: deliveries are signed with the new one from now on. */
  rotateSigningSecret(secret: string): void {
    this.#signingSecret = secret;
  }

  // ── OAuth ────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A person in workspace `team` approves the authorization request at `authorizationUrl` (Slack's consent screen):
   * answers the code and the state to send to the redirect URI. `deny` answers `error=access_denied`.
   */
  consent(authorizationUrl: string, who: { team: string; user: string; deny?: boolean }): { code?: string; state: string; error?: string } {
    const url = new URL(authorizationUrl);
    const state = url.searchParams.get("state") ?? "";
    if (who.deny) return { state, error: "access_denied" };
    if (url.pathname !== "/oauth/v2/authorize") throw new Error("not Slack's authorization URL");
    if (url.searchParams.get("client_id") !== this.clientId) throw new Error("unknown client_id");
    this.#ws(who.team);
    const split = (name: string) => (url.searchParams.get(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const code = `sim-code-${randomBytes(8).toString("hex")}`;
    this.#codes.set(code, { team: who.team, user: who.user, clientId: this.clientId, redirectUri: url.searchParams.get("redirect_uri") ?? "", botScopes: split("scope"), userScopes: split("user_scope"), expiresAt: this.#now() + 600_000, used: false });
    return { code, state };
  }

  /** The app is uninstalled from a workspace: every token for it stops working, and `app_uninstalled` is sent. */
  uninstall(team: string): void {
    const ws = this.#ws(team);
    ws.installed = false;
    ws.botScopes.clear();
    for (const token of this.#tokens.values()) if (token.team === team) token.revoked = true;
    for (const key of [...this.#userScopes.keys()]) if (key.startsWith(`${team}:`)) this.#userScopes.delete(key);
    this.#emit(team, { type: "app_uninstalled" }, { force: true });
  }

  /** Every token for the workspace expires now (rotation). */
  expireAccessTokens(team?: string): void {
    for (const token of this.#tokens.values()) if (!team || token.team === team) token.expiresAt = this.#now() - 1;
  }

  /** Looks up a token's state (tests check revocation). */
  token(value: string): Readonly<Token> | undefined {
    return this.#tokens.get(value);
  }

  failNext(fault: SimulatorFault): void {
    this.#faults.push(fault);
  }

  throttle(count: number): void {
    this.#throttles = count;
  }

  count(predicate: (request: { method: string; status: number; error?: string }) => boolean): number {
    return this.requests.filter(predicate).length;
  }

  messages(team: string, channel: string): Obj[] {
    return this.#ws(team).channels.get(channel)?.messages.filter((m) => !m._deleted) ?? [];
  }

  isMember(team: string, channel: string, user: string): boolean {
    return this.#ws(team).channels.get(channel)?.members.has(user) ?? false;
  }

  botUserId(team: string): string {
    return this.#ws(team).botUserId;
  }

  // ── Events and interactions ─────────────────────────────────────────────────────────────────────

  /** Signs a body as Slack does. `timestamp` in unix seconds (default now). */
  sign(body: string, options: { timestamp?: number; secret?: string; contentType?: string; retryNum?: number } = {}): Record<string, string> {
    const timestamp = String(options.timestamp ?? Math.floor(this.#now() / 1000));
    return {
      "content-type": options.contentType ?? "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": slackSignature(options.secret ?? this.#signingSecret, timestamp, body),
      ...(options.retryNum !== undefined ? { "x-slack-retry-num": String(options.retryNum), "x-slack-retry-reason": "http_timeout" } : {})
    };
  }

  pendingEvents(): readonly { eventId: string; type: string }[] {
    return this.#pending.map(({ eventId, type }) => ({ eventId, type }));
  }

  /** Delivers every pending event once; an event the app does not acknowledge with 2xx stays for `retryEvent`. */
  async flushEvents(): Promise<number[]> {
    const pending = this.#pending.splice(0);
    const statuses: number[] = [];
    for (const item of pending) statuses.push(await this.#send(item, undefined));
    return statuses;
  }

  /** Slack's retry of an event (same event id, X-Slack-Retry-Num). */
  async retryEvent(eventId: string, retryNum = 1): Promise<number> {
    const body = this.#sent.get(eventId);
    if (!body) throw new Error(`no event ${eventId} was sent`);
    return this.#send({ body, eventId, type: body.event.type }, retryNum);
  }

  /** The challenge Slack sends when a Request URL is saved; answers whether the app echoed it. */
  async verifyUrl(challenge = `sim-challenge-${randomBytes(6).toString("hex")}`): Promise<{ status: number; body?: string; echoed: boolean }> {
    const body = JSON.stringify({ token: "deprecated-verification-token", challenge, type: "url_verification" });
    const answer = await this.#post_(this.eventsUrl!, body, this.sign(body));
    this.deliveries.push({ kind: "url_verification", type: "url_verification", status: answer.status, ...(answer.body !== undefined ? { body: answer.body } : {}) });
    return { ...answer, echoed: answer.status === 200 && answer.body === challenge };
  }

  /** A person clicks a button (block_actions) or submits a view: the signed interactivity request. */
  async interact(team: string, user: string, interaction: { type?: "block_actions" | "view_submission" | "shortcut"; actionId?: string; value?: string; channel?: string; viewId?: string; triggerId?: string }): Promise<{ status: number; body?: string; contentType?: string }> {
    this.#ws(team);
    const type = interaction.type ?? "block_actions";
    const triggerId = interaction.triggerId ?? `${++this.#seq}.${randomBytes(4).toString("hex")}`;
    const payload: Obj = {
      type, token: "deprecated-verification-token", api_app_id: this.appId, team: { id: team, domain: this.#ws(team).domain }, user: { id: user, team_id: team }, trigger_id: triggerId,
      response_url: `https://hooks.slack.com/actions/${team}/secret-${randomBytes(6).toString("hex")}`,
      ...(interaction.channel ? { channel: { id: interaction.channel }, container: { type: "message", channel_id: interaction.channel } } : {}),
      ...(type === "block_actions" ? { actions: [{ action_id: interaction.actionId ?? "approve", value: interaction.value ?? "", type: "button", action_ts: String(this.#now() / 1000) }] } : {}),
      ...(type === "view_submission" ? { view: { id: interaction.viewId ?? "V0SIMVIEW", callback_id: interaction.actionId ?? "form", state: { values: {} } } } : {})
    };
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const answer = await this.#post_(this.interactionsUrl ?? this.eventsUrl!, body, this.sign(body, { contentType: "application/x-www-form-urlencoded" }));
    this.deliveries.push({ kind: "interaction", type, status: answer.status, ...(answer.body !== undefined ? { body: answer.body } : {}) });
    return answer;
  }

  async #post_(url: string, body: string, headers: Record<string, string>) {
    if (!this.#deliver || !url) throw new Error("no delivery target: configureDelivery first");
    return this.#deliver({ url, headers, body });
  }

  async #send(item: { body: Obj; eventId: string; type: string }, retryNum: number | undefined): Promise<number> {
    const body = JSON.stringify(item.body);
    const answer = await this.#post_(this.eventsUrl!, body, this.sign(body, retryNum !== undefined ? { retryNum } : {}));
    this.deliveries.push({ kind: "event", eventId: item.eventId, type: item.type, status: answer.status, ...(retryNum !== undefined ? { retryNum } : {}) });
    return answer.status;
  }

  #emit(team: string, event: Obj, options: { force?: boolean } = {}): string {
    const ws = this.#ws(team);
    const type = String(event.type);
    const eventId = `Ev${String(++this.#seq).padStart(8, "0")}`;
    if (!options.force && (!ws.installed || (this.subscriptions && !this.subscriptions.has(type)))) return eventId;
    const now = Math.floor(this.#now() / 1000);
    const body: Obj = {
      token: "deprecated-verification-token", team_id: team, api_app_id: this.appId, event: { ...event, event_ts: `${now}.000000` }, type: "event_callback", event_id: eventId, event_time: now,
      authorizations: [{ enterprise_id: null, team_id: team, user_id: ws.botUserId, is_bot: true, is_enterprise_install: false }], is_ext_shared_channel: false
    };
    this.#sent.set(eventId, body);
    this.#pending.push({ body, eventId, type });
    return eventId;
  }

  // ── Transport ────────────────────────────────────────────────────────────────────────────────────

  #server?: Server;

  /** Serves the simulator over loopback HTTP; `origin` becomes its address. */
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
    const answer = await this.fetch({ url: `${this.origin}${req.url}`, method: req.method ?? "GET", headers, body: Buffer.concat(chunks).toString("utf8") });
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
    const raw = typeof request.body === "string" ? request.body : request.body ? Buffer.from(request.body).toString("utf8") : "";
    const apiMethod = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    let response: Response;
    let tokenKind: "bot" | "user" | undefined;
    const fault = this.#faults.findIndex((f) => f.method === apiMethod);
    if (method !== "POST" || !apiMethod) {
      response = new Response("not found", { status: 404 });
    } else if (this.#throttles > 0 && apiMethod !== "oauth.v2.access") {
      this.#throttles -= 1;
      response = fail("ratelimited", {}, 429, { "retry-after": "1" });
    } else if (fault >= 0) {
      const f = this.#faults.splice(fault, 1)[0]!;
      if (f.afterApply) await this.#route(apiMethod, headers, raw);
      response = fail(f.error ?? "internal_error", {}, f.status ?? 200, f.retryAfter ? { "retry-after": f.retryAfter } : {});
    } else {
      const routed = await this.#route(apiMethod, headers, raw);
      response = routed.response;
      tokenKind = routed.tokenKind;
    }
    const peek = response.clone();
    let error: string | undefined;
    try { const b = (await peek.json()) as Obj; if (b.ok === false) error = b.error; } catch { /* not JSON */ }
    this.requests.push({ method: apiMethod || url.pathname, status: response.status, ...(error ? { error } : {}), ...(tokenKind ? { token: tokenKind } : {}) });
    return response;
  }

  async #route(apiMethod: string, headers: Record<string, string>, raw: string): Promise<{ response: Response; tokenKind?: "bot" | "user" }> {
    const args: Obj = {};
    if ((headers["content-type"] ?? "").startsWith("application/json")) {
      try { Object.assign(args, JSON.parse(raw || "{}")); } catch { return { response: fail("invalid_json") }; }
    } else {
      for (const [k, v] of new URLSearchParams(raw)) args[k] = v;
    }
    if (apiMethod === "oauth.v2.access") return { response: this.#tokenEndpoint(args, headers) };
    const spec = METHOD_SCOPES[apiMethod];
    if (!spec) return { response: fail("unknown_method") };
    const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
    if (!bearer) return { response: fail("not_authed") };
    const token = this.#tokens.get(bearer);
    if (!token) return { response: fail("invalid_auth") };
    if (token.revoked) return { response: fail("token_revoked"), tokenKind: token.kind };
    if (token.expiresAt !== null && token.expiresAt <= this.#now()) return { response: fail("token_expired"), tokenKind: token.kind };
    const needed = spec[token.kind];
    if (needed === null || needed === undefined) return { response: fail("not_allowed_token_type"), tokenKind: token.kind };
    if (needed.length && !needed.some((s) => token.scopes.has(s))) return { response: fail("missing_scope", { needed: needed[0], provided: [...token.scopes].join(",") }), tokenKind: token.kind };
    for (const key of ["blocks", "metadata"]) if (typeof args[key] === "string") { try { args[key] = JSON.parse(args[key]); } catch { return { response: fail("invalid_arguments") }; } }
    return { response: this.#api(apiMethod, args, token), tokenKind: token.kind };
  }

  #tokenEndpoint(args: Obj, headers: Record<string, string>): Response {
    let clientId = args.client_id;
    let secret = args.client_secret;
    const basic = /^Basic (.+)$/.exec(headers.authorization ?? "")?.[1];
    if (basic) [clientId, secret] = Buffer.from(basic, "base64").toString("utf8").split(":").map(decodeURIComponent);
    if (clientId !== this.clientId) return fail("invalid_client_id");
    if (secret !== this.clientSecret) return fail("bad_client_secret");
    if (args.grant_type === "refresh_token") {
      const entry = this.#refresh.get(String(args.refresh_token ?? ""));
      const old = entry && this.#tokens.get(entry.token);
      if (!entry || !old || old.revoked) return fail("invalid_refresh_token");
      this.#refresh.delete(String(args.refresh_token));
      old.revoked = true;
      const fresh = this.#issue(old.kind, old.team, old.user, old.scopes);
      return ok({ access_token: fresh.access, token_type: old.kind, scope: [...old.scopes].join(","), ...this.#rotationFields(fresh), team: { id: old.team, name: this.#ws(old.team).name }, app_id: this.appId, ...(old.kind === "bot" ? { bot_user_id: this.#ws(old.team).botUserId } : { user_id: old.user }) });
    }
    if (args.grant_type !== undefined && args.grant_type !== "authorization_code") return fail("invalid_grant_type");
    const code = this.#codes.get(String(args.code ?? ""));
    if (!code || code.clientId !== clientId) return fail("invalid_code");
    if (code.used) return fail("code_already_used");
    if (code.expiresAt <= this.#now()) return fail("invalid_code");
    if (args.redirect_uri !== undefined && args.redirect_uri !== code.redirectUri) return fail("bad_redirect_uri");
    code.used = true;
    const ws = this.#ws(code.team);
    const answer: Obj = { app_id: this.appId, team: { id: ws.id, name: ws.name }, enterprise: null, is_enterprise_install: false };
    if (code.botScopes.length) {
      for (const s of code.botScopes) ws.botScopes.add(s);
      ws.installed = true;
      ws.users.set(ws.botUserId, { id: ws.botUserId, team_id: ws.id, name: "appport-bot", real_name: "AppPort", is_bot: true, is_admin: false, deleted: false, tz: null, profile: { real_name: "AppPort", display_name: "appport" } });
      // Without rotation Slack reissues the workspace's existing bot token (with every scope granted so far).
      const existing = this.#rotation ? undefined : [...this.#tokens.values()].find((t) => t.kind === "bot" && t.team === ws.id && !t.revoked);
      let bot: { access: string; refresh?: string; expiresAt: number | null };
      if (existing) {
        existing.scopes = new Set(ws.botScopes);
        bot = { access: existing.value, expiresAt: existing.expiresAt };
      } else bot = this.#issue("bot", ws.id, ws.botUserId, ws.botScopes);
      Object.assign(answer, { access_token: bot.access, token_type: "bot", scope: [...ws.botScopes].join(","), bot_user_id: ws.botUserId, ...this.#rotationFields(bot) });
    }
    const authed: Obj = { id: code.user };
    if (code.userScopes.length) {
      const key = `${ws.id}:${code.user}`;
      const granted = this.#userScopes.get(key) ?? new Set<string>();
      for (const s of code.userScopes) granted.add(s);
      this.#userScopes.set(key, granted);
      const existing = this.#rotation ? undefined : [...this.#tokens.values()].find((t) => t.kind === "user" && t.team === ws.id && t.user === code.user && !t.revoked);
      let user: { access: string; refresh?: string; expiresAt: number | null };
      if (existing) {
        existing.scopes = new Set(granted);
        user = { access: existing.value, expiresAt: existing.expiresAt };
      } else user = this.#issue("user", ws.id, code.user, granted);
      Object.assign(authed, { scope: [...granted].join(","), access_token: user.access, token_type: "user", ...this.#rotationFields(user) });
    }
    answer.authed_user = authed;
    return ok(answer);
  }

  #issue(kind: "bot" | "user", team: string, user: string, scopes: Set<string>): { access: string; refresh?: string; expiresAt: number | null } {
    const prefix = kind === "bot" ? "xoxb" : "xoxp";
    const access = `${this.#rotation ? "xoxe." : ""}${prefix}-${team}-${randomBytes(9).toString("hex")}`;
    const expiresAt = this.#rotation ? this.#now() + this.#accessSeconds * 1000 : null;
    this.#tokens.set(access, { value: access, kind, team, user, scopes: new Set(scopes), expiresAt, revoked: false });
    if (!this.#rotation) return { access, expiresAt };
    const refresh = `xoxe-1-${randomBytes(12).toString("hex")}`;
    this.#refresh.set(refresh, { token: access });
    return { access, refresh, expiresAt };
  }

  #rotationFields(issued: { refresh?: string; expiresAt: number | null }): Obj {
    return issued.refresh && issued.expiresAt !== null ? { refresh_token: issued.refresh, expires_in: Math.round((issued.expiresAt - this.#now()) / 1000) } : {};
  }

  #api(method: string, args: Obj, token: Token): Response {
    const ws = this.#ws(token.team);
    const actor = token.user;
    const channelOf = (id: unknown) => (typeof id === "string" ? ws.channels.get(id) : undefined);
    const canSee = (c: Channel) => !c.isPrivate || c.members.has(actor);
    const page = <T>(items: T[]) => {
      const offset = args.cursor ? Number(Buffer.from(String(args.cursor), "base64url").toString("utf8")) : 0;
      const limit = Math.max(1, Math.min(Number(args.limit ?? this.#pageSize) || this.#pageSize, 1000));
      const slice = items.slice(offset, offset + limit);
      const next = offset + limit < items.length ? Buffer.from(String(offset + limit)).toString("base64url") : "";
      return { slice, next, more: next !== "" };
    };
    const channelView = (c: Channel) => ({ id: c.id, name: c.name, is_channel: !c.isPrivate, is_group: false, is_private: c.isPrivate, is_im: c.isIm, is_mpim: c.isMpim, is_archived: c.isArchived, is_member: c.members.has(actor), topic: { value: c.topic }, purpose: { value: c.purpose }, num_members: c.members.size, created: c.created });
    const userView = (u: Obj) => {
      const view = structuredClone(u);
      if (!token.scopes.has("users:read.email")) delete view.profile.email;
      return view;
    };
    const visible = (m: Obj) => {
      const { _deleted, _metadata, ...rest } = m;
      return args.include_all_metadata === "true" || args.include_all_metadata === true ? { ...rest, ...(_metadata ? { metadata: _metadata } : {}) } : rest;
    };

    switch (method) {
      case "auth.test":
        return ok({ url: `https://${ws.domain}.slack.com/`, team: ws.name, user: token.kind === "bot" ? "appport" : ws.users.get(actor)?.name ?? actor, team_id: ws.id, user_id: actor, ...(token.kind === "bot" ? { bot_id: ws.botId } : {}), is_enterprise_install: false });
      case "auth.revoke": {
        token.revoked = true;
        this.#emit(ws.id, { type: "tokens_revoked", tokens: token.kind === "bot" ? { bot: [actor] } : { oauth: [actor] } });
        return ok({ revoked: true });
      }
      case "team.info":
        return ok({ team: { id: ws.id, name: ws.name, domain: ws.domain, email_domain: "example.test" } });
      case "conversations.list": {
        const types = String(args.types ?? "public_channel").split(",").filter(Boolean);
        for (const type of types) {
          const scope = TYPE_SCOPE[type];
          if (!scope) return fail("invalid_types");
          if (!token.scopes.has(scope)) return fail("missing_scope", { needed: scope, provided: [...token.scopes].join(",") });
        }
        const wanted = [...ws.channels.values()].filter((c) => canSee(c) && (types.includes(c.isPrivate ? "private_channel" : "public_channel")) && !(args.exclude_archived === "true" && c.isArchived));
        const { slice, next } = page(wanted);
        return ok({ channels: slice.map(channelView), response_metadata: { next_cursor: next } });
      }
      case "conversations.info": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        return ok({ channel: channelView(c) });
      }
      case "conversations.members": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        const { slice, next } = page([...c.members]);
        return ok({ members: slice, response_metadata: { next_cursor: next } });
      }
      case "conversations.join": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        if (c.isPrivate) return fail("method_not_supported_for_channel_type");
        if (c.isArchived) return fail("is_archived");
        const already = c.members.has(actor);
        c.members.add(actor);
        if (!already) this.#emit(ws.id, { type: "member_joined_channel", user: actor, channel: c.id, channel_type: "C", team: ws.id });
        return ok({ channel: channelView(c), ...(already ? { warning: "already_in_channel", response_metadata: { warnings: ["already_in_channel"] } } : {}) });
      }
      case "conversations.history":
      case "conversations.replies": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        if (!c.members.has(actor) && (token.kind === "bot" || c.isPrivate)) return fail("not_in_channel");
        let list = c.messages.filter((m) => !m._deleted);
        if (method === "conversations.replies") {
          const parent = list.find((m) => m.ts === args.ts);
          if (!parent) return fail("thread_not_found");
          list = list.filter((m) => m.ts === args.ts || m.thread_ts === args.ts).sort((a, b) => Number(a.ts) - Number(b.ts));
        } else {
          list = list.filter((m) => !m.thread_ts || m.thread_ts === m.ts || m.reply_broadcast).sort((a, b) => Number(b.ts) - Number(a.ts));
          if (args.oldest) list = list.filter((m) => Number(m.ts) > Number(args.oldest) || (args.inclusive === "true" && m.ts === args.oldest));
          if (args.latest) list = list.filter((m) => Number(m.ts) < Number(args.latest) || (args.inclusive === "true" && m.ts === args.latest));
        }
        const { slice, next, more } = page(list);
        return ok({ messages: slice.map(visible), has_more: more, response_metadata: { next_cursor: next } });
      }
      case "chat.postMessage": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        if (c.isArchived) return fail("is_archived");
        if (!c.members.has(actor)) return fail("not_in_channel");
        if (!args.text && !args.blocks) return fail("no_text");
        if (args.thread_ts && !c.messages.some((m) => m.ts === args.thread_ts && !m._deleted)) return fail("thread_not_found");
        const message = this.#post(ws.id, c.id, {
          type: "message", text: args.text ?? "", ...(token.kind === "bot" ? { bot_id: ws.botId, user: ws.botUserId, app_id: this.appId } : { user: actor }),
          ...(args.blocks ? { blocks: args.blocks } : {}), ...(args.thread_ts ? { thread_ts: args.thread_ts, ...(args.reply_broadcast === "true" ? { reply_broadcast: true } : {}) } : {}),
          ...(args.metadata && typeof args.metadata.event_type === "string" ? { _metadata: { event_type: args.metadata.event_type, event_payload: args.metadata.event_payload ?? {} } } : {})
        });
        const { _metadata, ...shown } = message;
        return ok({ channel: c.id, ts: message.ts, message: shown });
      }
      case "chat.update":
      case "chat.delete": {
        const c = channelOf(args.channel);
        if (!c || !canSee(c)) return fail("channel_not_found");
        const message = c.messages.find((m) => m.ts === args.ts && !m._deleted);
        if (!message) return fail("message_not_found");
        if (message.user !== actor) return fail(method === "chat.update" ? "cant_update_message" : "cant_delete_message");
        if (method === "chat.delete") {
          message._deleted = true;
          this.#emit(ws.id, { type: "message", subtype: "message_deleted", channel: c.id, deleted_ts: message.ts, hidden: true });
          return ok({ channel: c.id, ts: message.ts });
        }
        if (args.text !== undefined) message.text = args.text;
        if (args.blocks !== undefined) message.blocks = args.blocks;
        message.edited = { user: actor, ts: `${Math.floor(this.#now() / 1000)}.000000` };
        this.#emit(ws.id, { type: "message", subtype: "message_changed", channel: c.id, message: { ts: message.ts, text: message.text, user: message.user } });
        return ok({ channel: c.id, ts: message.ts, text: message.text });
      }
      case "search.messages": {
        const query = String(args.query ?? "").toLowerCase();
        if (!query) return fail("no_query");
        const matches: Obj[] = [];
        for (const c of ws.channels.values()) {
          if (!c.members.has(actor) && c.isPrivate) continue;
          for (const m of c.messages) if (!m._deleted && String(m.text ?? "").toLowerCase().includes(query)) matches.push({ channel: { id: c.id, name: c.name }, ts: m.ts, user: m.user, text: m.text, permalink: `https://${ws.domain}.slack.com/archives/${c.id}/p${String(m.ts).replace(".", "")}` });
        }
        const count = Math.max(1, Math.min(Number(args.count ?? 20) || 20, 100));
        const pageNo = Math.max(1, Number(args.page ?? 1) || 1);
        return ok({ query: args.query, messages: { total: matches.length, matches: matches.slice((pageNo - 1) * count, pageNo * count), paging: { count, total: matches.length, page: pageNo, pages: Math.max(1, Math.ceil(matches.length / count)) } } });
      }
      case "users.info": {
        const u = ws.users.get(String(args.user ?? ""));
        return u ? ok({ user: userView(u) }) : fail("user_not_found");
      }
      case "users.lookupByEmail": {
        const u = [...ws.users.values()].find((x) => x.profile?.email === args.email);
        return u ? ok({ user: userView(u) }) : fail("users_not_found");
      }
      case "users.profile.get": {
        const u = ws.users.get(String(args.user ?? actor));
        return u ? ok({ profile: { ...userView(u).profile, status_text: "", status_emoji: "" } }) : fail("user_not_found");
      }
      default:
        return fail("unknown_method");
    }
  }

  #post(team: string, channel: string, message: Obj): Obj {
    const c = this.#ws(team).channels.get(channel);
    if (!c) throw new Error(`no channel ${channel} in ${team}`);
    const ts = `${Math.floor(this.#now() / 1000)}.${String(++this.#seq).padStart(6, "0")}`;
    const stored = { ...message, ts };
    c.messages.push(stored);
    if (message.thread_ts) {
      const parent = c.messages.find((m) => m.ts === message.thread_ts);
      if (parent) { parent.thread_ts = parent.ts; parent.reply_count = (parent.reply_count ?? 0) + 1; }
    }
    return stored;
  }

  #ws(team: string): Workspace {
    const ws = this.#workspaces.get(team);
    if (!ws) throw new Error(`no workspace ${team}`);
    return ws;
  }
}
