/**
 * A deterministic stand-in for Stripe, for development and tests: no network, no money. Extracted from SaaSKit
 * (`components/stripe/simulator.ts`) and made stricter where SaaSKit's was lenient:
 *
 *   - idempotency as Stripe does it: a key replays the first answer (`Idempotent-Replayed: true`), and the same key
 *     with different parameters or another endpoint is refused (400 `idempotency_error`); keys expire after 24 hours;
 *   - live and test mode: every object and event carries `livemode` from the key that made it, and a key of one mode
 *     cannot see objects of the other (404 `resource_missing`), as with Stripe;
 *   - restricted keys (`rk_`), a key that is not the account's is 401.
 *
 * It speaks the subset of Stripe's HTTP API the provider uses (form-encoded requests, Stripe's response and error
 * shapes) through `fetch(request)` in process, or over HTTP after `listen()`, which also serves a hosted-checkout
 * page. Events are signed exactly as Stripe signs them. Fault injection (`failNext`) makes a request answer an error
 * status, or lose its answer after Stripe acted on it, for testing unknown outcomes.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { signStripePayload } from "../webhooks.js";
import { detectStripeEnvironment, type StripeEnvironment } from "../environment.js";

type Obj = Record<string, any>;
export type Deliver = (rawBody: string, signature: string, event: Obj) => Promise<number>;

/** Stripe test payment methods the simulator understands. */
export const TEST_CARDS: Readonly<Record<string, { brand: string; last4: string; declines: boolean; declineCode?: string }>> = Object.freeze({
  pm_card_visa: { brand: "visa", last4: "4242", declines: false },
  pm_card_mastercard: { brand: "mastercard", last4: "4444", declines: false },
  pm_card_chargeDeclined: { brand: "visa", last4: "0002", declines: true, declineCode: "generic_decline" },
  pm_card_chargeDeclinedInsufficientFunds: { brand: "visa", last4: "9995", declines: true, declineCode: "insufficient_funds" }
});

/** Parses Stripe's form encoding (`a[b][0][c]=v`) into nested objects; array indexes become object keys "0", "1". */
export function parseForm(body: string): Obj {
  const out: Obj = {};
  for (const pair of body.split("&").filter(Boolean)) {
    const [rawKey, rawValue = ""] = pair.split("=");
    const key = decodeURIComponent(rawKey!.replace(/\+/g, " "));
    const value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    const path = key.replace(/\]/g, "").split("[");
    let node: Obj = out;
    path.forEach((segment, i) => {
      if (i === path.length - 1) node[segment] = value;
      else node = node[segment] ??= {};
    });
  }
  return out;
}

const listOf = (value: unknown): Obj[] => (value && typeof value === "object" ? Object.keys(value as Obj).sort((a, b) => Number(a) - Number(b)).map((k) => (value as Obj)[k]) : []);
const bool = (value: unknown) => value === "true" || value === true;

export interface SimulatorOptions {
  /** Signs test-mode events with this secret. Default: a random `whsec_test_…`. */
  webhookSecret?: string;
  /** Signs live-mode events. Default: a random `whsec_live_…`. */
  liveWebhookSecret?: string;
  /** Where events go (in process): raw body + signature; answer the HTTP status. Without it events are only kept. */
  deliver?: Deliver;
  /** Deliver the events of one action in reverse order (out-of-order testing). */
  reverseOrder?: boolean;
  /** Retries for a delivery answered with a non-2xx status. Default 3 attempts. */
  maxDeliveryAttempts?: number;
  publicUrl?: string;
  clock?: () => number;
}

/** A fault for the next matching request. */
export type SimulatorFault =
  | { readonly kind: "status"; readonly status: number; readonly body?: Obj; readonly headers?: Record<string, string>; readonly match?: RegExp }
  /** Stripe acts on the request, then the answer is lost (a reset or timeout): the outcome is unknown to the caller. */
  | { readonly kind: "lost-after-effect"; readonly match?: RegExp }
  /** The request never reaches Stripe. */
  | { readonly kind: "unreachable"; readonly match?: RegExp };

/** What the simulator answers for one request. */
export interface SimulatorRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export class StripeSimulator {
  readonly customers = new Map<string, Obj>();
  readonly sessions = new Map<string, Obj>();
  readonly intents = new Map<string, Obj>();
  readonly refunds = new Map<string, Obj>();
  readonly products = new Map<string, Obj>();
  readonly prices = new Map<string, Obj>();
  readonly subscriptions = new Map<string, Obj>();
  readonly events: Obj[] = [];
  readonly deliveries: Array<{ eventId: string; type: string; status: number; attempt: number }> = [];
  /** Every API request received, as Stripe saw it (method, path, headers lower-cased, raw body). */
  readonly requests: Array<{ method: string; path: string; query: string; headers: Record<string, string>; body: string }> = [];
  /** Customer → its card's behavior override ("decline" makes off-session charges fail). */
  readonly behavior = new Map<string, "ok" | "decline">();
  readonly secretKey = `sk_test_sim_${randomBytes(8).toString("hex")}`;
  readonly restrictedKey = `rk_test_sim_${randomBytes(8).toString("hex")}`;
  readonly liveSecretKey = `sk_live_sim_${randomBytes(8).toString("hex")}`;
  readonly liveRestrictedKey = `rk_live_sim_${randomBytes(8).toString("hex")}`;
  readonly webhookSecret: string;
  readonly liveWebhookSecret: string;
  url = "";
  private readonly idempotent = new Map<string, { fingerprint: string; status: number; body: Obj; at: number }>();
  private readonly faults: SimulatorFault[] = [];
  private server: Server | null = null;
  private pending = new Set<Promise<unknown>>();
  private seq = 0;

  constructor(private readonly options: SimulatorOptions = {}) {
    this.webhookSecret = options.webhookSecret ?? `whsec_test_${randomBytes(12).toString("hex")}`;
    this.liveWebhookSecret = options.liveWebhookSecret ?? `whsec_live_${randomBytes(12).toString("hex")}`;
  }

  now(): number {
    return (this.options.clock ?? Date.now)();
  }
  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}_sim${String(this.seq).padStart(6, "0")}${randomBytes(3).toString("hex")}`;
  }
  private created() {
    return Math.floor(this.now() / 1000);
  }

  /** The keys this account accepts, by environment. */
  modeOf(key: string): StripeEnvironment | null {
    if (key === this.secretKey || key === this.restrictedKey) return "test";
    if (key === this.liveSecretKey || key === this.liveRestrictedKey) return "live";
    return null;
  }

  /** Queues a fault for the next request (whose path matches `match`, when given). */
  failNext(fault: SimulatorFault): void {
    this.faults.push(fault);
  }

  // ─── In process ────────────────────────────────────────────────────────────────────────────

  /** Answers one API request as Stripe would. Throws (like `fetch`) for an `unreachable` or `lost-after-effect` fault. */
  async fetch(request: SimulatorRequest): Promise<Response> {
    const url = new URL(request.url);
    const method = (request.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers ?? {})) headers[k.toLowerCase()] = v;
    const raw = request.body === undefined ? "" : typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body);
    const answer = this.answer(method, url.pathname, url.search.replace(/^\?/, ""), headers, raw);
    if (answer.lost) throw new TypeError(answer.lost);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json", "request-id": `req_sim_${randomBytes(6).toString("hex")}`, ...answer.headers } });
  }

  private takeFault(path: string): SimulatorFault | undefined {
    const index = this.faults.findIndex((fault) => !fault.match || fault.match.test(path));
    return index === -1 ? undefined : this.faults.splice(index, 1)[0];
  }

  private answer(method: string, path: string, query: string, headers: Record<string, string>, raw: string): { status: number; body: Obj; headers?: Record<string, string>; lost?: string } {
    this.requests.push({ method, path, query, headers, body: raw });
    const fault = this.takeFault(path);
    if (fault?.kind === "unreachable") return { status: 0, body: {}, lost: "fetch failed: connect ECONNREFUSED (simulated)" };
    if (fault?.kind === "status") return { status: fault.status, body: fault.body ?? { error: { type: fault.status >= 500 ? "api_error" : "invalid_request_error", message: `Simulated ${fault.status}` } }, ...(fault.headers ? { headers: fault.headers } : {}) };
    const auth = /^Bearer (.+)$/.exec(headers.authorization ?? "");
    const mode = auth ? this.modeOf(auth[1]!) : null;
    if (!mode) return { status: 401, body: { error: { type: "invalid_request_error", message: auth && detectStripeEnvironment(auth[1]!) ? "Invalid API Key provided: ****" : "You did not provide an API key." } } };
    const params = parseForm(method === "GET" ? query : raw);
    const key = method === "POST" ? headers["idempotency-key"] : undefined;
    if (key) {
      const cacheKey = `${mode} ${key}`;
      const fingerprint = `${method} ${path} ${raw}`;
      const hit = this.idempotent.get(cacheKey);
      if (hit && this.now() - hit.at < IDEMPOTENCY_TTL_MS) {
        if (hit.fingerprint !== fingerprint) {
          return { status: 400, body: { error: { type: "idempotency_error", message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}' if you meant to execute a different request.` } } };
        }
        return fault?.kind === "lost-after-effect" ? { status: 0, body: {}, lost: "socket hang up (simulated)" } : { status: hit.status, body: hit.body, headers: { "idempotent-replayed": "true" } };
      }
      const [status, body] = this.api(method, path, params, mode);
      if (status !== 401 && status !== 429) this.idempotent.set(cacheKey, { fingerprint, status, body, at: this.now() });
      if (fault?.kind === "lost-after-effect") return { status: 0, body: {}, lost: "socket hang up (simulated)" };
      return { status, body, headers: { "idempotency-key": key } };
    }
    const [status, body] = this.api(method, path, params, mode);
    if (fault?.kind === "lost-after-effect") return { status: 0, body: {}, lost: "socket hang up (simulated)" };
    return { status, body };
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────────────────────

  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    const addr = this.server.address() as { port: number };
    this.url = `http://${host}:${addr.port}`;
    return this.url;
  }
  async close(): Promise<void> {
    await this.settled();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }
  /** Waits until every queued delivery (and its retries) has finished. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://sim");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (status: number, body: Obj | string, type = "application/json", extra: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": type, ...extra });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    try {
      if (url.pathname.startsWith("/v1/")) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
        const answer = this.answer(req.method ?? "GET", url.pathname, url.search.replace(/^\?/, ""), headers, raw);
        if (answer.lost) return void res.destroy();
        return send(answer.status, answer.body, "application/json", answer.headers ?? {});
      }
      const checkout = url.pathname.match(/^\/checkout\/([^/]+)$/);
      if (checkout && req.method === "GET") return send(200, this.checkoutPage(checkout[1]!), "text/html; charset=utf-8");
      const complete = url.pathname.match(/^\/checkout\/([^/]+)\/complete$/);
      if (complete && req.method === "POST") {
        const form = parseForm(raw);
        const result = this.completeCheckout(complete[1]!, (form.card as string) ?? "pm_card_visa");
        res.writeHead(303, { location: result.redirect });
        return void res.end();
      }
      return send(404, { error: { type: "invalid_request_error", message: `Unrecognized request URL (${req.method}: ${url.pathname}).` } });
    } catch (e) {
      return send(500, { error: { type: "api_error", message: (e as Error).message } });
    }
  }

  // ─── The API ───────────────────────────────────────────────────────────────────────────────

  private api(method: string, path: string, body: Obj, mode: StripeEnvironment): [number, Obj] {
    const livemode = mode === "live";
    const missing = (what: string, id?: string): [number, Obj] => [404, { error: { type: "invalid_request_error", code: "resource_missing", param: "id", message: id ? `No such ${what}: '${id}'` : `No such ${what}` } }];
    /** An object of this mode, or undefined (Stripe hides the other mode's objects). */
    const mine = <T extends Obj>(map: Map<string, T>, id: unknown): T | undefined => {
      const o = typeof id === "string" ? map.get(id) : undefined;
      return o && o.livemode === livemode ? o : undefined;
    };
    const list = (data: Obj[], url: string, limit: unknown): [number, Obj] => {
      const n = Math.min(100, Math.max(1, Number(limit ?? 10) || 10));
      return [200, { object: "list", data: data.slice(0, n), has_more: data.length > n, url }];
    };
    const search = (all: Iterable<Obj>, url: string, query: unknown, limit: unknown): [number, Obj] => {
      const clauses = parseSearchQuery(String(query ?? ""));
      if (!clauses) return [400, { error: { type: "invalid_request_error", message: "Invalid search query" } }];
      const data = [...all].filter((o) => o.livemode === livemode && clauses.every((c) => (c.field === "metadata" ? o.metadata?.[c.key!] === c.value : String(o[c.field]) === c.value))).reverse();
      const n = Math.min(100, Math.max(1, Number(limit ?? 10) || 10));
      return [200, { object: "search_result", data: data.slice(0, n), has_more: data.length > n, next_page: null, url }];
    };
    const newest = (map: Map<string, Obj>) => [...map.values()].filter((o) => o.livemode === livemode).reverse();

    // Customers
    if (method === "POST" && path === "/v1/customers") {
      const c = { id: this.id("cus"), object: "customer", name: body.name ?? null, email: body.email ?? null, description: body.description ?? null, phone: body.phone ?? null, metadata: body.metadata ?? {}, invoice_settings: { default_payment_method: null }, livemode, created: this.created() };
      this.customers.set(c.id, c);
      this.emit([{ type: "customer.created", object: c }], livemode);
      return [200, c];
    }
    if (method === "GET" && path === "/v1/customers/search") return search(this.customers.values(), path, body.query, body.limit);
    const customer = path.match(/^\/v1\/customers\/([^/]+)$/);
    if (customer) {
      const c = mine(this.customers, customer[1]);
      if (!c) return missing("customer", customer[1]);
      if (method === "GET") return [200, c.deleted ? { id: c.id, object: "customer", deleted: true } : c];
      if (method === "DELETE") {
        for (const sub of this.subscriptions.values()) if (sub.customer === c.id && sub.status !== "canceled") this.cancelSubscription(sub);
        c.deleted = true;
        return [200, { id: c.id, object: "customer", deleted: true }];
      }
    }

    // Checkout sessions
    if (method === "POST" && path === "/v1/checkout/sessions") {
      const c = mine(this.customers, body.customer);
      if (!c || c.deleted) return missing("customer", body.customer);
      const first = listOf(body.line_items)[0];
      const priced = first?.price ? mine(this.prices, first.price) : undefined;
      const s = {
        id: this.id(livemode ? "cs_live" : "cs_test"),
        object: "checkout.session",
        mode: body.mode,
        customer: body.customer,
        client_reference_id: body.client_reference_id ?? null,
        status: "open",
        payment_status: "unpaid",
        success_url: body.success_url,
        cancel_url: body.cancel_url ?? null,
        metadata: body.metadata ?? {},
        amount_total: Number(first?.price_data?.unit_amount ?? priced?.unit_amount ?? 0) * Number(first?.quantity ?? 1),
        currency: first?.price_data?.currency ?? priced?.currency ?? "usd",
        url: "",
        payment_intent: null as string | null,
        setup_intent: null as string | null,
        subscription: null as string | null,
        livemode,
        created: this.created(),
        description: first?.price_data?.product_data?.name ?? "Set up a payment method",
        pi_metadata: body.payment_intent_data?.metadata ?? body.metadata ?? {}
      };
      s.url = `${this.options.publicUrl ?? (this.url || "https://checkout.stripe.sim")}/checkout/${s.id}`;
      this.sessions.set(s.id, s);
      return [200, publicSession(s)];
    }
    if (method === "GET" && path === "/v1/checkout/sessions") {
      return list(newest(this.sessions).filter((s) => (!body.customer || s.customer === body.customer) && (!body.payment_intent || s.payment_intent === body.payment_intent)).map(publicSession), path, body.limit);
    }
    const session = path.match(/^\/v1\/checkout\/sessions\/([^/]+)$/);
    if (method === "GET" && session) {
      const s = mine(this.sessions, session[1]);
      return s ? [200, publicSession(s)] : missing("checkout.session", session[1]);
    }

    // Payment intents
    if (method === "POST" && path === "/v1/payment_intents") {
      const c = body.customer !== undefined ? mine(this.customers, body.customer) : undefined;
      if (body.customer !== undefined && (!c || c.deleted)) return missing("customer", body.customer);
      const card = body.payment_method !== undefined ? TEST_CARDS[body.payment_method] : undefined;
      if (body.payment_method !== undefined && !card) return missing("payment_method", body.payment_method);
      const confirm = bool(body.confirm);
      const declines = confirm && !!card && (card.declines || (c ? this.behavior.get(c.id) === "decline" : false));
      const status = !confirm ? (card ? "requires_confirmation" : "requires_payment_method") : declines ? "requires_payment_method" : "succeeded";
      const pi: Obj = {
        id: this.id("pi"),
        object: "payment_intent",
        amount: Number(body.amount),
        amount_received: status === "succeeded" ? Number(body.amount) : 0,
        currency: body.currency,
        customer: c?.id ?? null,
        payment_method: body.payment_method ?? null,
        description: body.description ?? null,
        status,
        latest_charge: status === "succeeded" ? this.id("ch") : null,
        metadata: body.metadata ?? {},
        last_payment_error: declines ? { type: "card_error", code: "card_declined", decline_code: card!.declineCode ?? "generic_decline", message: "Your card was declined." } : null,
        livemode,
        created: this.created()
      };
      this.intents.set(pi.id, pi);
      if (confirm) this.emit([{ type: declines ? "payment_intent.payment_failed" : "payment_intent.succeeded", object: pi }], livemode);
      if (declines) return [402, { error: { type: "card_error", code: "card_declined", decline_code: card!.declineCode ?? "generic_decline", message: "Your card was declined.", payment_intent: pi } }];
      return [200, pi];
    }
    if (method === "GET" && path === "/v1/payment_intents/search") return search(this.intents.values(), path, body.query, body.limit);
    const intent = path.match(/^\/v1\/payment_intents\/([^/]+)$/);
    if (method === "GET" && intent) {
      const pi = mine(this.intents, intent[1]);
      return pi ? [200, pi] : missing("payment_intent", intent[1]);
    }

    // Payment methods (test cards are payment methods in both modes, as Stripe's test tokens are in test mode)
    const pm = path.match(/^\/v1\/payment_methods\/([^/]+)$/);
    if (method === "GET" && pm) {
      const card = TEST_CARDS[pm[1]!];
      if (!card || livemode) return missing("payment_method", pm[1]);
      return [200, { id: pm[1], object: "payment_method", type: "card", customer: null, card: { brand: card.brand, last4: card.last4, exp_month: 12, exp_year: new Date(this.now()).getUTCFullYear() + 3 }, livemode, created: this.created() }];
    }

    // Refunds
    if (method === "POST" && path === "/v1/refunds") {
      const pi = mine(this.intents, body.payment_intent);
      if (!pi) return missing("payment_intent", body.payment_intent);
      if (pi.status !== "succeeded") return [400, { error: { type: "invalid_request_error", code: "charge_not_refundable", message: "This PaymentIntent does not have a successful charge to refund." } }];
      const already = [...this.refunds.values()].filter((r) => r.payment_intent === pi.id && r.status !== "failed" && r.status !== "canceled").reduce((sum, r) => sum + r.amount, 0);
      const amount = Number(body.amount ?? pi.amount_received - already);
      if (amount + already > pi.amount_received) return [400, { error: { type: "invalid_request_error", code: "charge_already_refunded", message: "Refund amount exceeds the charge." } }];
      const r = { id: this.id("re"), object: "refund", amount, currency: pi.currency, payment_intent: pi.id, charge: pi.latest_charge ?? null, status: "succeeded", reason: body.reason ?? null, failure_reason: null as string | null, metadata: body.metadata ?? {}, created: this.created(), livemode };
      this.refunds.set(r.id, r);
      this.emit([{ type: "refund.created", object: publicRefund(r) }], livemode);
      return [200, publicRefund(r)];
    }
    if (method === "GET" && path === "/v1/refunds") return list(newest(this.refunds).filter((r) => !body.payment_intent || r.payment_intent === body.payment_intent).map(publicRefund), path, body.limit);

    // Products and prices (enough to price a subscription)
    if (method === "POST" && path === "/v1/products") {
      const p = { id: this.id("prod"), object: "product", name: body.name, active: true, metadata: body.metadata ?? {}, livemode, created: this.created() };
      this.products.set(p.id, p);
      return [200, p];
    }
    if (method === "POST" && path === "/v1/prices") {
      let product = body.product as string | undefined;
      if (!product && body.product_data?.name) {
        const p = { id: this.id("prod"), object: "product", name: body.product_data.name, active: true, metadata: {}, livemode, created: this.created() };
        this.products.set(p.id, p);
        product = p.id;
      }
      if (!product || !mine(this.products, product)) return missing("product", product);
      const price = { id: this.id("price"), object: "price", product, currency: body.currency, unit_amount: Number(body.unit_amount), recurring: body.recurring ? { interval: body.recurring.interval, interval_count: Number(body.recurring.interval_count ?? 1) } : null, type: body.recurring ? "recurring" : "one_time", active: true, livemode, created: this.created() };
      this.prices.set(price.id, price);
      return [200, price];
    }

    // Subscriptions
    if (method === "POST" && path === "/v1/subscriptions") {
      const c = mine(this.customers, body.customer);
      if (!c || c.deleted) return missing("customer", body.customer);
      const items = listOf(body.items);
      if (!items.length) return [400, { error: { type: "invalid_request_error", param: "items", message: "Missing required param: items." } }];
      for (const item of items) {
        const price = mine(this.prices, item.price);
        if (!price) return missing("price", item.price);
        if (!price.recurring) return [400, { error: { type: "invalid_request_error", param: "items", message: "The price specified is set to `type=one_time` but this field only accepts prices with `type=recurring`." } }];
      }
      const trial = body.trial_period_days !== undefined ? Number(body.trial_period_days) : 0;
      const hasMethod = !!(body.default_payment_method ?? c.invoice_settings.default_payment_method);
      if (!trial && !hasMethod && body.payment_behavior !== "default_incomplete") return [400, { error: { type: "invalid_request_error", code: "resource_missing", message: "This customer has no attached payment source or default payment method." } }];
      const now = this.created();
      const sub = {
        id: this.id("sub"),
        object: "subscription",
        customer: c.id,
        status: trial ? "trialing" : hasMethod ? "active" : "incomplete",
        cancel_at_period_end: bool(body.cancel_at_period_end),
        canceled_at: null as number | null,
        current_period_end: now + (trial ? trial * 86400 : 30 * 86400),
        latest_invoice: this.id("in"),
        items: { object: "list", data: items.map((item) => ({ id: this.id("si"), object: "subscription_item", price: this.prices.get(item.price), quantity: Number(item.quantity ?? 1) })) },
        metadata: body.metadata ?? {},
        livemode,
        created: now
      };
      this.subscriptions.set(sub.id, sub);
      this.emit([{ type: "customer.subscription.created", object: sub }], livemode);
      return [200, sub];
    }
    if (method === "GET" && path === "/v1/subscriptions/search") return search(this.subscriptions.values(), path, body.query, body.limit);
    const subscription = path.match(/^\/v1\/subscriptions\/([^/]+)$/);
    if (subscription) {
      const sub = mine(this.subscriptions, subscription[1]);
      if (!sub) return missing("subscription", subscription[1]);
      if (method === "GET") return [200, sub];
      if (method === "DELETE") {
        if (sub.status === "canceled") return [400, { error: { type: "invalid_request_error", code: "resource_missing", message: `No such subscription: '${sub.id}'` } }];
        return [200, this.cancelSubscription(sub)];
      }
    }

    // Events
    if (method === "GET" && path === "/v1/events") {
      const types = body.types ? listOf(body.types).map(String) : body.type ? [String(body.type)] : null;
      const gte = body.created?.gte !== undefined ? Number(body.created.gte) : undefined;
      const data = this.events.filter((e) => e.livemode === livemode && (!types || types.some((t) => (t.endsWith(".*") ? e.type.startsWith(t.slice(0, -1)) : e.type === t))) && (gte === undefined || e.created >= gte)).reverse();
      const after = body.starting_after ? data.findIndex((e) => e.id === body.starting_after) : -1;
      return list(after >= 0 ? data.slice(after + 1) : data, path, body.limit);
    }
    const event = path.match(/^\/v1\/events\/([^/]+)$/);
    if (method === "GET" && event) {
      const e = this.events.find((x) => x.id === event[1] && x.livemode === livemode);
      return e ? [200, e] : missing("event", event[1]);
    }

    return [404, { error: { type: "invalid_request_error", message: `Unrecognized request URL (${method}: ${path}).` } }];
  }

  private cancelSubscription(sub: Obj): Obj {
    sub.status = "canceled";
    sub.canceled_at = this.created();
    this.emit([{ type: "customer.subscription.deleted", object: sub }], sub.livemode === true);
    return sub;
  }

  // ─── Hosted checkout ───────────────────────────────────────────────────────────────────────

  /** What a person does on the hosted page: pay (or save a card) with a test card. */
  completeCheckout(sessionId: string, card = "pm_card_visa"): { redirect: string; status: "complete" | "declined" } {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`No such checkout session ${sessionId}`);
    const base = this.options.publicUrl ?? (this.url || "https://checkout.stripe.sim");
    if (s.status !== "open") return { redirect: s.success_url, status: "complete" };
    const info = TEST_CARDS[card] ?? TEST_CARDS.pm_card_visa!;
    if (s.mode === "payment" && info.declines) return { redirect: `${base}/checkout/${s.id}?declined=1`, status: "declined" };
    const customer = this.customers.get(s.customer)!;
    customer.invoice_settings.default_payment_method = card;
    s.status = "complete";
    const livemode = s.livemode === true;
    const pmObj = { id: card, object: "payment_method", type: "card", customer: customer.id, card: { brand: info.brand, last4: info.last4, exp_month: 12, exp_year: new Date(this.now()).getUTCFullYear() + 3 }, livemode };
    const events: Array<{ type: string; object: Obj }> = [{ type: "payment_method.attached", object: pmObj }];
    if (s.mode === "payment") {
      const pi = { id: this.id("pi"), object: "payment_intent", amount: s.amount_total, amount_received: s.amount_total, currency: s.currency, customer: customer.id, payment_method: card, description: s.description, status: "succeeded", latest_charge: this.id("ch"), metadata: s.pi_metadata, last_payment_error: null, livemode, created: this.created() };
      this.intents.set(pi.id, pi);
      s.payment_intent = pi.id;
      s.payment_status = "paid";
      events.push({ type: "checkout.session.completed", object: publicSession(s) }, { type: "payment_intent.succeeded", object: pi });
    } else {
      s.setup_intent = this.id("seti");
      s.payment_status = "no_payment_required";
      events.push({ type: "setup_intent.succeeded", object: { id: s.setup_intent, object: "setup_intent", customer: customer.id, payment_method: card, metadata: s.metadata, livemode } }, { type: "checkout.session.completed", object: publicSession(s) });
    }
    this.emit(events, livemode);
    return { redirect: s.success_url, status: "complete" };
  }

  /** The hosted checkout page's URL for a session (served after `listen()`). */
  checkoutUrl(sessionId: string): string {
    return `${this.options.publicUrl ?? this.url}/checkout/${sessionId}`;
  }

  private checkoutPage(id: string): string {
    const s = this.sessions.get(id);
    if (!s) return "<!doctype html><title>Not found</title><p>No such checkout session.</p>";
    const amount = s.mode === "payment" ? `${(s.amount_total / 100).toFixed(2)} ${String(s.currency).toUpperCase()}` : "No charge today";
    const esc = (v: string) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout (simulated Stripe test mode)</title>
<style>body{font:15px system-ui,sans-serif;background:#f6f7fb;color:#1a1d29;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;border-radius:14px;box-shadow:0 8px 30px #0002;padding:28px;width:min(420px,92vw)}h1{font-size:18px;margin:0 0 4px}.amt{font-size:30px;font-weight:700;margin:12px 0}.badge{display:inline-block;background:#fff3cd;color:#7a5b00;border-radius:999px;padding:2px 10px;font-size:12px}label{display:block;margin:10px 0;padding:10px;border:1px solid #dde;border-radius:8px;cursor:pointer}button{width:100%;padding:12px;border:0;border-radius:8px;background:#635bff;color:#fff;font-weight:600;font-size:15px;margin-top:12px;cursor:pointer}</style></head>
<body><main><span class="badge">Simulated Stripe · ${s.livemode ? "live" : "test"} mode · no real money</span><h1>${esc(s.description)}</h1><div class="amt">${esc(amount)}</div>
<form method="post" action="/checkout/${esc(id)}/complete">
<label><input type="radio" name="card" value="pm_card_visa" checked> Visa •••• 4242 (succeeds)</label>
<label><input type="radio" name="card" value="pm_card_mastercard"> Mastercard •••• 4444 (succeeds)</label>
<label><input type="radio" name="card" value="pm_card_chargeDeclined"> Visa •••• 0002 (declined)</label>
<button type="submit">${s.mode === "payment" ? "Pay" : "Save card"}</button></form>
<p><a href="${esc(s.cancel_url ?? s.success_url)}">Cancel and return</a></p></main></body></html>`;
  }

  // ─── Events ────────────────────────────────────────────────────────────────────────────────

  private emit(items: Array<{ type: string; object: Obj }>, livemode: boolean) {
    const events = items.map(({ type, object }) => ({ id: this.id("evt"), object: "event", api_version: "2024-06-20", type, created: this.created(), livemode, data: { object: JSON.parse(JSON.stringify(object)) } }));
    this.events.push(...events);
    if (!this.options.deliver) return;
    const ordered = this.options.reverseOrder ? [...events].reverse() : events;
    const run = (async () => {
      await Promise.resolve(); // after the API response, as Stripe does
      for (const e of ordered) await this.deliver(e);
    })();
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
  }

  /** The body and `Stripe-Signature` Stripe would send for an event. */
  signed(event: Obj): { raw: string; signature: string; headers: Record<string, string> } {
    const raw = JSON.stringify(event);
    const signature = signStripePayload(raw, event.livemode ? this.liveWebhookSecret : this.webhookSecret, this.now());
    return { raw, signature, headers: { "content-type": "application/json", "stripe-signature": signature } };
  }

  /** Sends one event (again): Stripe redelivers on failure and sometimes duplicates. */
  async deliver(event: Obj, attempt = 1): Promise<number> {
    const { raw, signature } = this.signed(event);
    let status = 0;
    try {
      status = this.options.deliver ? await this.options.deliver(raw, signature, event) : 0;
    } catch {
      status = 599;
    }
    this.deliveries.push({ eventId: event.id, type: event.type, status, attempt });
    if ((status < 200 || status >= 300) && attempt < (this.options.maxDeliveryAttempts ?? 3)) return this.deliver(event, attempt + 1);
    return status;
  }
  async redeliver(eventId: string): Promise<number> {
    const e = this.events.find((x) => x.id === eventId);
    if (!e) throw new Error(`No event ${eventId}`);
    return this.deliver(e);
  }
}

/** A checkout session as Stripe shows it (without the simulator's own bookkeeping). */
function publicSession(s: Obj): Obj {
  const { description: _d, pi_metadata: _m, ...rest } = s;
  return { ...rest };
}
function publicRefund(r: Obj): Obj {
  const { livemode: _l, ...rest } = r;
  return { ...rest };
}

/**
 * The subset of Stripe's search query language the simulator understands: clauses joined by AND, each
 * `metadata['key']:'value'` or `field:'value'`. Null when the query is not of that form.
 */
export function parseSearchQuery(query: string): Array<{ field: string; key?: string; value: string }> | null {
  const clauses: Array<{ field: string; key?: string; value: string }> = [];
  const literal = "'((?:[^'\\\\]|\\\\.)*)'";
  const clause = new RegExp(`^\\s*(?:metadata\\[${literal}\\]|([a-z_]+)):${literal}\\s*`);
  const unescape = (v: string) => v.replace(/\\(.)/g, "$1");
  let rest = query;
  while (rest.length) {
    const m = clause.exec(rest);
    if (!m) return null;
    clauses.push(m[1] !== undefined ? { field: "metadata", key: unescape(m[1]), value: unescape(m[3]!) } : { field: m[2]!, value: unescape(m[3]!) });
    rest = rest.slice(m[0].length);
    if (!rest.length) break;
    const and = /^AND\s+/.exec(rest);
    if (!and) return null;
    rest = rest.slice(and[0].length);
  }
  return clauses.length ? clauses : null;
}
