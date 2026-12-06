/**
 * Stripe webhooks (RFC 0001 §8): `Stripe-Signature` verification with several secrets (rotation), a timestamp
 * tolerance that is checked both ways, and constant-time comparison; and normalization to provider-neutral events.
 *
 *   Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>[,v1=…]
 *
 * The HMAC is computed over the body's bytes exactly as received, never over a re-encoded string.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { s, type Infer } from "@appport/schema";
import type { JsonValue } from "@appport/protocol";
import type { NormalizedProviderEvent, ProviderWebhookEvent, WebhookRefusal, WebhookRefusalReason } from "@appport/core";
import type { StripeEnvironment } from "./environment.js";
import { redactDeep } from "./credentials.js";

/** Stripe's default tolerance: a delivery signed more than this long ago is refused. */
export const DEFAULT_TOLERANCE_SECONDS = 300;
/** A delivery whose timestamp is more than this far in the future is refused too (clock skew allowance). */
export const DEFAULT_FUTURE_TOLERANCE_SECONDS = 300;
export const SIGNATURE_HEADER = "stripe-signature";

export interface VerifyOptions {
  /** Default 300. */
  readonly toleranceSeconds?: number;
  /** Default 300. */
  readonly futureToleranceSeconds?: number;
}

const encoder = new TextEncoder();
const bytes = (raw: Uint8Array | string): Uint8Array => (typeof raw === "string" ? encoder.encode(raw) : raw);

function refusal(reason: WebhookRefusalReason, message: string): WebhookRefusal {
  return { refused: true, reason, message };
}

function hmac(secret: string, timestamp: string, raw: Uint8Array): Buffer {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
}

/** Parses `Stripe-Signature`: the timestamp and every `v1` signature (decoded), or null when malformed. */
export function parseSignatureHeader(header: string): { timestamp: string; signatures: Buffer[] } | null {
  let timestamp: string | undefined;
  const signatures: Buffer[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1" && /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) signatures.push(Buffer.from(value, "hex"));
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !signatures.length) return null;
  return { timestamp, signatures };
}

/**
 * Checks a `Stripe-Signature` header against the raw body with each secret. Answers the signed timestamp, or a
 * refusal: `missing_header`, `malformed` (no `t` or no `v1`), `stale_timestamp` (signed more than `toleranceSeconds`
 * ago, or more than `futureToleranceSeconds` ahead), `bad_signature` (no secret matches). Every comparison is
 * constant-time over equal-length digests.
 */
export function verifyStripeSignature(raw: Uint8Array | string, header: string | null | undefined, secrets: readonly string[], now: Date = new Date(), options: VerifyOptions = {}): { ok: true; timestamp: number } | WebhookRefusal {
  if (!header) return refusal("missing_header", "missing Stripe-Signature header");
  const parsed = parseSignatureHeader(header);
  if (!parsed) return refusal("malformed", "malformed Stripe-Signature header (needs t= and v1=)");
  const usable = secrets.filter((secret) => typeof secret === "string" && secret.length > 0);
  if (!usable.length) return refusal("bad_signature", "no webhook signing secret is configured");
  const timestamp = Number(parsed.timestamp);
  const age = now.getTime() / 1000 - timestamp;
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const ahead = options.futureToleranceSeconds ?? DEFAULT_FUTURE_TOLERANCE_SECONDS;
  if (age > tolerance) return refusal("stale_timestamp", `signed ${Math.round(age)}s ago, outside the ${tolerance}s tolerance`);
  if (-age > ahead) return refusal("stale_timestamp", `signed ${Math.round(-age)}s in the future, beyond the ${ahead}s allowance`);
  const body = bytes(raw);
  let match = false;
  for (const secret of usable) {
    const expected = hmac(secret, parsed.timestamp, body);
    for (const signature of parsed.signatures) {
      // Evaluate every pair: no early exit that would tell which secret or entry matched.
      if (signature.length === expected.length && timingSafeEqual(signature, expected)) match = true;
    }
  }
  return match ? { ok: true, timestamp } : refusal("bad_signature", "signature does not match any configured secret");
}

/** The `Stripe-Signature` header value Stripe would send for this body at time `at` (tests and simulators). */
export function signStripePayload(raw: Uint8Array | string, secret: string, at: Date | number = Date.now()): string {
  const t = Math.floor((typeof at === "number" ? at : at.getTime()) / 1000);
  return `t=${t},v1=${hmac(secret, String(t), bytes(raw)).toString("hex")}`;
}

function header(headers: Readonly<Record<string, string>> | Headers, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const record = headers as Readonly<Record<string, string>>;
  if (record[name] !== undefined) return record[name];
  const found = Object.keys(record).find((key) => key.toLowerCase() === name);
  return found ? record[found] : undefined;
}

/**
 * Verifies one delivery and parses it: the event `{ id, type, occurredAt, payload }` or a refusal. A body that is
 * correctly signed but is not a Stripe event (`id`, `type`, `created`) is refused as `malformed`. Never throws.
 */
export function verifyStripeWebhook(raw: Uint8Array | string, headers: Readonly<Record<string, string>> | Headers, secrets: readonly string[], now: Date = new Date(), options: VerifyOptions = {}): ProviderWebhookEvent | WebhookRefusal {
  try {
    const verified = verifyStripeSignature(raw, header(headers, SIGNATURE_HEADER), secrets, now, options);
    if ("refused" in verified) return verified;
    let event: unknown;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return refusal("malformed", "the body is not JSON");
    }
    const e = event as Record<string, unknown>;
    if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.id !== "string" || !e.id || typeof e.type !== "string" || !e.type || typeof e.created !== "number") {
      return refusal("malformed", "the body is not a Stripe event (id, type, created)");
    }
    return { id: e.id, type: e.type, occurredAt: new Date(e.created * 1000).toISOString(), payload: event as JsonValue };
  } catch (error) {
    return refusal("malformed", `the delivery could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── Normalization ────────────────────────────────────────────────────────────────────────────────

/**
 * Which metadata keys carry the application's own references. The defaults are SaaSKit's, so its events normalize
 * exactly as before; another application names its own.
 */
export interface MetadataKeys {
  readonly accountId?: string;
  readonly invoiceId?: string;
  readonly checkoutId?: string;
  readonly refundId?: string;
}
export const DEFAULT_METADATA_KEYS: Required<MetadataKeys> = Object.freeze({ accountId: "accountId", invoiceId: "invoiceId", checkoutId: "checkoutId", refundId: "refundId" });

const opt = s.optional;
const common = {
  eventId: s.string({ minLength: 1 }),
  providerType: s.string({ minLength: 1, description: "Stripe's event type, e.g. payment_intent.succeeded" }),
  occurredAt: s.string({ minLength: 1, description: "ISO 8601, from the event's created" }),
  created: s.integer({ description: "Epoch milliseconds" }),
  livemode: s.boolean(),
  metadata: s.record(s.string()),
  accountId: opt(s.string()),
  invoiceId: opt(s.string()),
  checkoutId: opt(s.string()),
  refundId: opt(s.string())
};
const card = s.object({ ref: s.string(), brand: s.string(), last4: s.string(), expMonth: s.integer(), expYear: s.integer() });

/** The normalized events, by name (the provider prefix `stripe.` is added by `normalize`). */
export const STRIPE_EVENTS = {
  "checkout.completed": s.object({ ...common, checkoutRef: s.string(), customerRef: opt(s.string()), mode: s.enum(["payment", "setup", "subscription"] as const), paymentRef: opt(s.string()), subscriptionRef: opt(s.string()) }),
  "payment.succeeded": s.object({ ...common, paymentRef: s.string(), amount: s.integer(), currency: s.string(), customerRef: opt(s.string()), paymentMethodRef: opt(s.string()) }),
  "payment.failed": s.object({ ...common, paymentRef: s.string(), amount: s.integer(), currency: s.string(), customerRef: opt(s.string()), failureReason: s.string(), failureCode: opt(s.string()) }),
  "refund.succeeded": s.object({ ...common, refundRef: s.string(), paymentRef: opt(s.string()), amount: s.integer(), currency: s.string() }),
  "refund.failed": s.object({ ...common, refundRef: s.string(), paymentRef: opt(s.string()), amount: s.integer(), currency: opt(s.string()), failureReason: s.string() }),
  "payment_method.updated": s.object({ ...common, customerRef: opt(s.string()), paymentMethod: card }),
  ignored: s.object(common)
} as const;

export type StripeEventName = keyof typeof STRIPE_EVENTS;
export type StripeNormalizedData<N extends StripeEventName = StripeEventName> = Infer<(typeof STRIPE_EVENTS)[N]>;
export interface StripeNormalizedEvent<N extends StripeEventName = StripeEventName> extends NormalizedProviderEvent {
  readonly type: `stripe.${N}`;
  readonly data: StripeNormalizedData<N> & JsonValue;
}

export interface NormalizeOptions {
  readonly metadataKeys?: MetadataKeys;
}

type Obj = Record<string, any>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const ref = (v: unknown): string | undefined => str(v) ?? (v && typeof v === "object" ? str((v as Obj).id) : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Accepts a verified event (`verify`'s answer) or a raw Stripe event object. */
function stripeEventOf(event: ProviderWebhookEvent | Obj): Obj {
  const candidate = event as ProviderWebhookEvent;
  if (candidate && typeof candidate.occurredAt === "string" && "payload" in candidate && candidate.payload && typeof candidate.payload === "object") return candidate.payload as Obj;
  return event as Obj;
}

/**
 * Translates a Stripe event into the provider-neutral vocabulary (SaaSKit's, extended): checkout.completed,
 * payment.succeeded, payment.failed, refund.succeeded, refund.failed, payment_method.updated, and `ignored` for
 * every other type. Unlike SaaSKit, Stripe's own `refund.failed` event is normalized (SaaSKit dropped it as ignored).
 */
export function normalizeStripeEvent(event: ProviderWebhookEvent | Obj, options: NormalizeOptions = {}): StripeNormalizedEvent {
  const e = stripeEventOf(event);
  const keys = { ...DEFAULT_METADATA_KEYS, ...(options.metadataKeys ?? {}) };
  const o: Obj = e?.data?.object && typeof e.data.object === "object" ? e.data.object : {};
  const metadata: Record<string, string> = {};
  if (o.metadata && typeof o.metadata === "object") for (const [k, v] of Object.entries(o.metadata as Obj)) if (typeof v === "string") metadata[k] = v;
  const created = num(e.created) * 1000;
  const base = defined({
    eventId: String(e.id),
    providerType: String(e.type),
    occurredAt: new Date(created).toISOString(),
    created,
    livemode: e.livemode === true,
    metadata,
    accountId: metadata[keys.accountId],
    invoiceId: metadata[keys.invoiceId],
    checkoutId: metadata[keys.checkoutId],
    refundId: metadata[keys.refundId]
  });
  const out = <N extends StripeEventName>(name: N, data: Record<string, unknown>): StripeNormalizedEvent => ({ type: `stripe.${name}`, data: redactDeep(defined({ ...base, ...data })) as never });
  const refundFailed = () => out("refund.failed", { refundRef: String(o.id), paymentRef: ref(o.payment_intent), amount: num(o.amount), currency: str(o.currency), failureReason: str(o.failure_reason) ?? str(o.status) ?? "failed" });
  switch (e.type) {
    case "checkout.session.completed":
      return out("checkout.completed", {
        checkoutRef: String(o.id),
        customerRef: ref(o.customer),
        mode: o.mode === "setup" || o.mode === "subscription" ? o.mode : "payment",
        paymentRef: ref(o.payment_intent),
        subscriptionRef: ref(o.subscription),
        accountId: metadata[keys.accountId] ?? str(o.client_reference_id)
      });
    case "payment_intent.succeeded":
      return out("payment.succeeded", { paymentRef: String(o.id), amount: num(o.amount_received ?? o.amount), currency: String(o.currency ?? ""), customerRef: ref(o.customer), paymentMethodRef: ref(o.payment_method) });
    case "payment_intent.payment_failed":
      return out("payment.failed", { paymentRef: String(o.id), amount: num(o.amount), currency: String(o.currency ?? ""), customerRef: ref(o.customer), failureReason: str(o.last_payment_error?.message) ?? str(o.last_payment_error?.code) ?? "payment failed", failureCode: str(o.last_payment_error?.decline_code) ?? str(o.last_payment_error?.code) });
    case "refund.failed":
      return refundFailed();
    case "refund.created":
    case "refund.updated":
      if (o.status === "succeeded") return out("refund.succeeded", { refundRef: String(o.id), paymentRef: ref(o.payment_intent), amount: num(o.amount), currency: String(o.currency ?? "") });
      if (o.status === "failed" || o.status === "canceled") return refundFailed();
      return out("ignored", {});
    case "setup_intent.succeeded":
    case "payment_method.attached":
      return out("payment_method.updated", {
        customerRef: ref(o.customer),
        paymentMethod:
          o.object === "payment_method"
            ? { ref: String(o.id), brand: String(o.card?.brand ?? "card"), last4: String(o.card?.last4 ?? "????"), expMonth: num(o.card?.exp_month), expYear: num(o.card?.exp_year) }
            : { ref: ref(o.payment_method) ?? "", brand: "", last4: "", expMonth: 0, expYear: 0 }
      });
    default:
      return out("ignored", {});
  }
}

// ── parseWebhook ─────────────────────────────────────────────────────────────────────────────────

export interface ParseWebhookOptions extends VerifyOptions, NormalizeOptions {
  /** The host's clock. Default: now. */
  readonly now?: Date;
  /**
   * The environment of the connection the webhook endpoint belongs to (`environments.detect` of its key). An event
   * whose `livemode` disagrees is refused (`environment_mismatch`): a test-mode event never reaches live handling.
   */
  readonly environment?: StripeEnvironment;
}

export type ParsedWebhook =
  | { readonly accepted: true; readonly event: ProviderWebhookEvent; readonly normalized: StripeNormalizedEvent; readonly dedupeKey: string }
  | { readonly accepted: false; readonly reason: WebhookRefusalReason | "environment_mismatch"; readonly message: string };

/**
 * Verify, then normalize: the application's one call for an inbound Stripe delivery. `dedupeKey` (`stripe:<event
 * id>`) is what a host deduplicates on: Stripe redelivers and sometimes duplicates events. Never throws.
 */
export function parseWebhook(raw: Uint8Array | string, headers: Readonly<Record<string, string>> | Headers, secrets: readonly string[], options: ParseWebhookOptions = {}): ParsedWebhook {
  const verified = verifyStripeWebhook(raw, headers, secrets, options.now ?? new Date(), options);
  if ("refused" in verified) return { accepted: false, reason: verified.reason, message: verified.message };
  const livemode = (verified.payload as Obj).livemode === true;
  if (options.environment && livemode !== (options.environment === "live")) {
    return { accepted: false, reason: "environment_mismatch", message: `a ${livemode ? "live" : "test"}-mode event reached an endpoint whose connection is ${options.environment} mode` };
  }
  try {
    return { accepted: true, event: verified, normalized: normalizeStripeEvent(verified, options), dedupeKey: `stripe:${verified.id}` };
  } catch (error) {
    return { accepted: false, reason: "malformed", message: `the event could not be normalized: ${error instanceof Error ? error.message : String(error)}` };
  }
}
