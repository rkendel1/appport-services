/**
 * The Prodigi operations as `appport.provider/2` capabilities (RFC 0001 §6).
 *
 * Creating and cancelling an order are consequential: they require an idempotency key from the caller (the package
 * never invents one), call `effect.begin()` immediately before the request, and declare how an unknown outcome is
 * verified by reading Prodigi back (an order by the caller's merchant reference; a cancelled order by id). Prodigi
 * takes the idempotency key in the order body (`idempotencyKey`), not a header, and has none for cancel: a repeated
 * cancel answers ActionNotAvailable and changes nothing.
 *
 * Every other operation is an observation. A quote is a POST but creates nothing.
 */
import { AppPortError, type StateVerification } from "@appport/protocol";
import { ProviderError, providerCapability, type ProviderCallContext, type ProviderCapability } from "@appport/core";
import type { Infer, Schema } from "@appport/schema";
import { CREATE_TIMEOUT_MS, prodigiRequest, describeFailures, type ProdigiObject, type ProdigiRequest, type ProdigiRuntime } from "./http.js";
import * as S from "./schemas.js";

type Ctx = ProviderCallContext<ProdigiRuntime>;

// ── Projections ──────────────────────────────────────────────────────────────────────────────────

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The number of minor units in a currency (USD 2, JPY 0, BHD 3), from the platform's ISO 4217 data. */
export function currencyExponent(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** A Prodigi decimal string as money, in minor units by exact decimal arithmetic (never through a float). */
export function toMoney(amount: unknown, currency: unknown): S.ProdigiMoney {
  const text = typeof amount === "number" ? String(amount) : String(amount ?? "0");
  const code = String(currency ?? "").toUpperCase();
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!match) throw new ProviderError(`Prodigi sent an amount that is not a decimal: ${JSON.stringify(text)}`, { code: "INTERNAL_ERROR", retryable: false, outcome: "failed" });
  const [, sign, whole = "0", fraction = ""] = match;
  const exp = currencyExponent(code);
  const padded = (fraction + "0".repeat(exp + 1)).slice(0, exp + 1);
  let minor = Number(whole || "0") * 10 ** exp + Number(padded.slice(0, exp) || "0");
  if (Number(padded[exp]) >= 5) minor += 1;
  return { amount: text, currency: code, minor: sign ? -minor : minor };
}

export function toProduct(raw: ProdigiObject, attributes: Record<string, string> | undefined): S.ProdigiProduct {
  const dims = raw.productDimensions as { width?: number; height?: number; units?: string } | undefined;
  const perInch = dims?.units === "cm" ? 2.54 : dims?.units === "mm" ? 25.4 : 1;
  const inches = (v: number | undefined) => Math.round(((v ?? 0) / perInch) * 1000) / 1000;
  const declared: Record<string, string[]> = {};
  for (const [k, values] of Object.entries((raw.attributes ?? {}) as Record<string, unknown>)) declared[k] = Array.isArray(values) ? values.map(String) : [];
  return { sku: String(raw.sku), description: String(raw.description ?? raw.sku), widthIn: inches(dims?.width), heightIn: inches(dims?.height), attributes: declared, match: attributes ? matchVariant(raw, declared, attributes) : null };
}

/**
 * The print areas and destinations of the variants that match the chosen attributes.
 *
 * An attribute with more than one value must be chosen: Prodigi refuses the item otherwise (MissingRequiredAttributes,
 * seen in the sandbox for GLOBAL-MET-*'s `finish`); single-valued ones may be left out (GLOBAL-FAP-* with {}).
 * Prodigi lists the same attributes once per lab, each with its own shipsTo (GLOBAL-BLP-11X14 has one entry for
 * Asia-Pacific and Canada and one for everywhere else): all of them count, and where labs differ the print area is
 * the most demanding one.
 */
function matchVariant(raw: ProdigiObject, declared: Record<string, string[]>, chosen: Record<string, string>): S.ProdigiProduct["match"] {
  if (Object.entries(declared).some(([k, values]) => values.length > 1 && !(k in chosen))) return null;
  const want = Object.entries(chosen);
  const variants = (Array.isArray(raw.variants) ? raw.variants : []) as Array<{ attributes?: Record<string, string>; shipsTo?: string[]; printAreaSizes?: Record<string, { horizontalResolution: number; verticalResolution: number }> }>;
  const matches = variants.filter((v) => want.every(([k, val]) => lower(v.attributes?.[k]) === lower(val)));
  if (!matches.length) return null;
  const areas = new Map<string, { name: string; width: number; height: number; required: boolean }>();
  const required = (raw.printAreas ?? {}) as Record<string, { required?: boolean }>;
  for (const v of matches)
    for (const [name, size] of Object.entries(v.printAreaSizes ?? {})) {
      const seen = areas.get(name);
      if (!seen || size.horizontalResolution * size.verticalResolution > seen.width * seen.height)
        areas.set(name, { name, width: Math.round(size.horizontalResolution), height: Math.round(size.verticalResolution), required: required[name]?.required ?? name === "default" });
    }
  return { printAreas: [...areas.values()], shipsTo: [...new Set(matches.flatMap((v) => v.shipsTo ?? []))].sort() };
}

export function toQuote(raw: ProdigiObject): S.ProdigiQuote {
  const c = (raw.costSummary ?? {}) as Record<string, { amount: string; currency: string } | undefined>;
  if (!c.totalCost) throw new ProviderError("Prodigi sent a quote without totalCost", { code: "INTERNAL_ERROR", retryable: false, outcome: "failed" });
  const currency = c.totalCost.currency;
  const m = (x: { amount: string; currency: string } | undefined) => (x ? toMoney(x.amount, x.currency) : toMoney("0", currency));
  return { shippingMethod: String(raw.shipmentMethod ?? ""), items: m(c.items), shipping: m(c.shipping), tax: m(c.totalTax), total: m(c.totalCost), fulfillmentCountry: strOrNull(raw.shipments?.[0]?.fulfillmentLocation?.countryCode) };
}

/** Prodigi's stage and per-step details, folded into one progress value. */
export function progressOf(stage: string, details: Record<string, string>, shipped: boolean): S.OrderProgress {
  const s = lower(stage);
  if (s === "cancelled") return "cancelled";
  if (s === "complete") return "complete";
  if (Object.values(details).some((v) => lower(v) === "error")) return "problem";
  if (shipped || lower(details.shipping) === "complete") return "shipped";
  if (["inprogress", "complete"].includes(lower(details.inProduction))) return "in_production";
  return "received";
}

export function toOrder(raw: ProdigiObject): S.ProdigiOrder {
  const details: Record<string, string> = {};
  for (const [k, v] of Object.entries((raw.status?.details ?? {}) as Record<string, unknown>)) if (typeof v === "string") details[k] = v;
  const shipments = ((raw.shipments ?? []) as ProdigiObject[]).map((s) => ({
    id: strOrNull(s.id),
    status: String(s.status ?? ""),
    carrier: typeof s.carrier === "string" ? s.carrier : strOrNull(s.carrier?.name),
    service: typeof s.carrier === "object" ? strOrNull(s.carrier?.service) : null,
    trackingNumber: strOrNull(s.tracking?.number),
    trackingUrl: strOrNull(s.tracking?.url),
    dispatchDate: strOrNull(s.dispatchDate)
  }));
  const charges = ((raw.charges ?? []) as ProdigiObject[]).filter((c) => c?.totalCost?.amount !== undefined);
  let charged: S.ProdigiMoney | null = null;
  for (const c of charges) {
    const m = toMoney(c.totalCost.amount, c.totalCost.currency);
    charged = charged ? { amount: ((charged.minor + m.minor) / 10 ** currencyExponent(m.currency)).toFixed(currencyExponent(m.currency)), currency: m.currency, minor: charged.minor + m.minor } : m;
  }
  const stage = String(raw.status?.stage ?? "");
  return {
    id: String(raw.id),
    merchantReference: strOrNull(raw.merchantReference),
    created: strOrNull(raw.created),
    stage,
    details,
    progress: progressOf(stage, details, shipments.some((s) => lower(s.status) === "shipped")),
    issues: ((raw.status?.issues ?? []) as ProdigiObject[]).map((i) => ({ errorCode: String(i.errorCode ?? "issue"), description: strOrNull(i.description) })),
    shipments,
    charged
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────

const call = (context: Ctx, request: ProdigiRequest, what: string, accept?: readonly number[]) => prodigiRequest({ connection: context.connection, signal: context.signal, runtime: context.provider.runtime }, request, what, accept);
const enc = encodeURIComponent;

async function getOrNull(context: Ctx, path: string, what: string): Promise<ProdigiObject | null> {
  try {
    return (await call(context, { method: "GET", path, consequential: false }, what)).body;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
}

/** Customer details never go to the call record: only the non-personal detail named here. */
async function effectful(context: Ctx, request: Omit<ProdigiRequest, "consequential">, detail: Record<string, string>, what: string, accept?: readonly number[]) {
  await context.effect.begin({ prodigi: `${request.method} ${request.path.replace(/\/ord_[A-Za-z0-9]+/g, "/{id}")}`, ...detail });
  return call(context, { ...request, consequential: true }, what, accept);
}

function stateVerification(id: string, capability: string, input: StateVerification["via"]["input"], expect: StateVerification["expect"]): { verify: StateVerification[] } {
  return { verify: [{ id, kind: "state", via: { capability, version: 1, input }, expect }] };
}

function op<I extends Schema, O extends Schema>(options: {
  name: string;
  description: string;
  input: I;
  output: O;
  effect: "consequential" | "observation";
  permission: string;
  integration?: { verify: StateVerification[] };
  idempotency?: { required: boolean; header?: string };
  handler: (input: Infer<I>, context: Ctx) => Promise<Infer<O>>;
}): ProviderCapability<ProdigiRuntime> {
  return providerCapability<ProdigiRuntime, Infer<I>, Infer<O>>({
    name: options.name,
    version: 1,
    description: options.description,
    input: options.input as never,
    output: options.output as never,
    effect: options.effect,
    authorization: [options.permission],
    authority: options.permission,
    ...(options.idempotency ? { idempotency: options.idempotency } : {}),
    ...(options.integration ? { integration: { ...options.integration, authority: options.permission } } : {}),
    handler: options.handler as never
  });
}

// ── Capabilities ─────────────────────────────────────────────────────────────────────────────────

export const productsGet = op({
  name: "prodigi.products.get",
  description: "A product's dimensions and attributes; with attributes, the matching variants' print areas (pixels) and destinations. Null for an unknown SKU.",
  input: S.productsGetInput,
  output: S.nullableProduct,
  effect: "observation",
  permission: "prodigi.products.read",
  async handler(input, context) {
    const body = await getOrNull(context, `/products/${enc(input.sku)}`, `product ${input.sku}`);
    if (!body?.product) return null;
    return toProduct(body.product, input.attributes);
  }
});

export const quotesCreate = op({
  name: "prodigi.quotes.create",
  description: "Prodigi's cost to make and ship items to a country, per shipping method. Creates nothing.",
  input: S.quotesCreateInput,
  output: S.quotesCreateOutput,
  effect: "observation",
  permission: "prodigi.quotes.read",
  async handler(input, context) {
    const payload = {
      destinationCountryCode: input.destinationCountryCode,
      currencyCode: input.currencyCode,
      ...(input.shippingMethod ? { shippingMethod: input.shippingMethod } : {}),
      items: input.items.map((i) => ({ sku: i.sku, copies: i.copies, attributes: i.attributes ?? {}, assets: [{ printArea: "default" }] }))
    };
    const { body } = await call(context, { method: "POST", path: "/quotes", body: payload, consequential: false }, "a quote");
    if (lower(body.outcome) === "validationfailed") throw new ProviderError(`Prodigi refused the quote: ${describeFailures(body)}`, { code: "INVALID_REQUEST", retryable: false, outcome: "failed", providerCode: String(body.outcome), details: { failures: body.failures ?? {} } });
    const issues = ((body.issues ?? []) as ProdigiObject[]).map((i) => String(i.errorCode ?? "issue"));
    return { quotes: ((body.quotes ?? []) as ProdigiObject[]).map(toQuote), issues };
  }
});

export const ordersCreate = op({
  name: "prodigi.orders.create",
  description: "Submit an order for production. The idempotency key is Prodigi's idempotencyKey (a repeat answers alreadyexists with the same order). Verified by finding the order by its merchant reference.",
  input: S.ordersCreateInput,
  output: S.ordersCreateOutput,
  effect: "consequential",
  permission: "prodigi.orders.write",
  // Prodigi reads the key from the body, so no header is named.
  idempotency: { required: true },
  integration: stateVerification("order-by-merchant-reference", "prodigi.orders.find", { merchantReference: { $input: "/merchantReference" } }, [{ at: "/orders/0/id", exists: true }]),
  async handler(input, context) {
    const key = context.idempotencyKey;
    if (!key) throw new AppPortError("INVALID_REQUEST", "prodigi.orders.create needs an idempotency key", { details: { reason: "IDEMPOTENCY_KEY_REQUIRED" } });
    const payload = { ...input, idempotencyKey: key };
    const { body } = await effectful(context, { method: "POST", path: "/orders", body: payload, timeoutMs: Math.max(context.provider.runtime.timeoutMs, CREATE_TIMEOUT_MS) }, { merchantReference: input.merchantReference, items: String(input.items.length) }, "an order");
    const outcome = lower(body.outcome);
    if (outcome === "validationfailed") throw new ProviderError(`Prodigi refused the order: ${describeFailures(body)}`, { code: "INVALID_REQUEST", retryable: false, outcome: "failed", providerCode: String(body.outcome), details: { failures: body.failures ?? {} } });
    if (outcome === "onhold") return { outcome: "onhold" as const, order: null, orderId: strOrNull(body.order?.id) };
    if (outcome !== "created" && outcome !== "createdwithissues" && outcome !== "alreadyexists") {
      throw new ProviderError(`Prodigi answered ${String(body.outcome ?? "no outcome")} to an order`, { code: "INTERNAL_ERROR", retryable: false, outcome: "unknown", ...(body.outcome ? { providerCode: String(body.outcome) } : {}) });
    }
    if (!body.order?.id) throw new ProviderError(`Prodigi answered ${String(body.outcome)} without an order`, { code: "INTERNAL_ERROR", retryable: false, outcome: "unknown" });
    const order = toOrder(body.order);
    return { outcome: outcome as "created" | "createdwithissues" | "alreadyexists", order, orderId: order.id };
  }
});

export const ordersGet = op({
  name: "prodigi.orders.get",
  description: "An order by Prodigi id, with its stage, shipments and tracking. Null when Prodigi has none (or it is on hold).",
  input: S.ordersGetInput,
  output: S.nullableOrder,
  effect: "observation",
  permission: "prodigi.orders.read",
  async handler(input, context) {
    const body = await getOrNull(context, `/orders/${enc(input.id)}`, `order ${input.id}`);
    return body?.order ? toOrder(body.order) : null;
  }
});

export const ordersFind = op({
  name: "prodigi.orders.find",
  description: "The orders carrying exactly this merchant reference (normally none or one).",
  input: S.ordersFindInput,
  output: S.ordersFindOutput,
  effect: "observation",
  permission: "prodigi.orders.read",
  async handler(input, context) {
    const { body } = await call(context, { method: "GET", path: `/orders?merchantReferences=${enc(input.merchantReference)}&top=10`, consequential: false }, "a list of orders");
    // Prodigi's filter is a match, not necessarily exact: keep only the exact reference.
    return { orders: ((body.orders ?? []) as ProdigiObject[]).filter((o) => o.merchantReference === input.merchantReference).map(toOrder) };
  }
});

export const ordersCancel = op({
  name: "prodigi.orders.cancel",
  description: "Cancel an order that has not gone into production. A second cancel answers notcancellable and changes nothing. Verified by reading the order's stage.",
  input: S.ordersCancelInput,
  output: S.ordersCancelOutput,
  effect: "consequential",
  permission: "prodigi.orders.write",
  // Prodigi has no idempotency key for actions; the action itself is idempotent in effect.
  idempotency: { required: true },
  integration: stateVerification("order-cancelled", "prodigi.orders.get", { id: { $input: "/id" } }, [{ at: "/stage", equals: "Cancelled" }]),
  async handler(input, context) {
    const { status, body } = await effectful(context, { method: "POST", path: `/orders/${enc(input.id)}/actions/cancel` }, {}, `cancelling ${input.id}`, [200, 400]);
    const outcome = lower(body.outcome);
    const order = body.order?.id ? toOrder(body.order) : null;
    if (outcome === "cancelled") return { outcome: "cancelled" as const, order };
    if (outcome === "actionnotavailable") return { outcome: "notcancellable" as const, order };
    if (outcome === "failedtocancel") return { outcome: "failed" as const, order };
    throw new ProviderError(`Prodigi answered ${String(body.outcome ?? `HTTP ${status}`)} to a cancel`, { code: "INTERNAL_ERROR", status, retryable: false, outcome: status === 400 ? "failed" : "unknown" });
  }
});

/** Every Prodigi capability, in a stable order. */
export const PRODIGI_CAPABILITIES = [productsGet, quotesCreate, ordersCreate, ordersGet, ordersFind, ordersCancel] as const;
