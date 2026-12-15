/**
 * The typed shapes of the Prodigi operations (RFC 0001 §6: real input and output schemas, never generic records).
 *
 * Inputs use Prodigi's own field names (Print API v4.0), so what a caller writes is what Prodigi receives. Outputs are
 * projections of Prodigi's objects onto the fields declared here, plus a few normalizations that only make sense for
 * Prodigi (its order stage vocabulary, its decimal money strings): a caller depends on nothing undeclared.
 */
import { s, type Infer } from "@appport/schema";

const str = () => s.string({ minLength: 1 });
const nstr = () => s.nullable(s.string());
const country = () => s.string({ pattern: "^[A-Z]{2}$", description: "ISO 3166-1 alpha-2 country code, upper case" });
const currency = () => s.string({ pattern: "^[A-Z]{3}$", description: "ISO 4217 currency code, upper case" });
const attributes = () => s.record(s.string());

export const SHIPPING_METHODS = ["Budget", "Standard", "Express", "Overnight"] as const;
export const shippingMethod = () => s.enum(SHIPPING_METHODS);

/** Prodigi money: its decimal string kept as sent, and the same amount in the currency's minor unit. */
export const money = () =>
  s.object({
    amount: s.string({ description: "Decimal string exactly as Prodigi sent it, e.g. \"12.50\"" }),
    currency: s.string(),
    minor: s.integer({ description: "The amount in the currency's minor unit (cents), for arithmetic" })
  });
export type ProdigiMoney = Infer<ReturnType<typeof money>>;

// ── Products ─────────────────────────────────────────────────────────────────────────────────────

export const productsGetInput = s.object({
  sku: str(),
  attributes: s.optional(attributes())
});

const printAreaSize = s.object({ name: s.string(), width: s.integer(), height: s.integer(), required: s.boolean() });

export const productObject = s.object({
  sku: s.string(),
  description: s.string(),
  /** Inches, converted from Prodigi's `productDimensions` units. */
  widthIn: s.number(),
  heightIn: s.number(),
  attributes: s.record(s.array(s.string())),
  /**
   * The match for `input.attributes`: the print areas (pixels, the most demanding lab where labs differ) and the
   * countries those variants ship to. Null when no attributes were given, an attribute with a choice was left
   * unchosen, or no variant matches.
   */
  match: s.nullable(s.object({ printAreas: s.array(printAreaSize), shipsTo: s.array(s.string()) }))
});
export type ProdigiProduct = Infer<typeof productObject>;
export const nullableProduct = s.nullable(productObject);

// ── Quotes ───────────────────────────────────────────────────────────────────────────────────────

const quoteItem = s.object({ sku: str(), copies: s.integer({ minimum: 1 }), attributes: s.optional(attributes()) });

export const quotesCreateInput = s.object({
  destinationCountryCode: country(),
  currencyCode: currency(),
  shippingMethod: s.optional(shippingMethod()),
  items: s.array(quoteItem, { minItems: 1 })
});

export const quoteObject = s.object({
  shippingMethod: s.string(),
  items: money(),
  shipping: money(),
  tax: money(),
  /** Prodigi's `totalCost`: authoritative, never rebuilt from the parts (it includes inserts and tax). */
  total: money(),
  fulfillmentCountry: nstr()
});
export const quotesCreateOutput = s.object({
  quotes: s.array(quoteObject),
  /** Prodigi's quote-level issue codes, e.g. `destinationCountryCode.UsSalesTaxWarning` (US sales tax is not included). */
  issues: s.array(s.string())
});
export type ProdigiQuote = Infer<typeof quoteObject>;

// ── Orders ───────────────────────────────────────────────────────────────────────────────────────

const address = s.object({
  line1: str(),
  line2: s.optional(s.string()),
  postalOrZipCode: str(),
  countryCode: country(),
  townOrCity: str(),
  stateOrCounty: s.optional(s.string())
});

export const recipient = s.object({
  name: str(),
  email: s.optional(s.string()),
  phoneNumber: s.optional(s.string()),
  address
});

const asset = s.object({
  printArea: str(),
  url: s.string({ pattern: "^(https://|http://(127\\.0\\.0\\.1|localhost)[:/])", description: "Where Prodigi downloads the print file: https (a short-lived signed URL). Plain http only to this machine, for local stand-ins." }),
  md5Hash: s.optional(s.string({ pattern: "^[a-f0-9]{32}$" }))
});

const orderItem = s.object({
  merchantReference: s.optional(s.string({ maxLength: 120 })),
  sku: str(),
  copies: s.integer({ minimum: 1 }),
  sizing: s.optional(s.enum(["fillPrintArea", "fitPrintArea", "stretchToPrintArea"] as const)),
  attributes: s.optional(attributes()),
  recipientCost: s.optional(s.object({ amount: s.string({ pattern: "^\\d+(\\.\\d{1,2})?$" }), currency: currency() })),
  assets: s.array(asset, { minItems: 1 })
});

export const ordersCreateInput = s.object(
  {
    merchantReference: s.string({ minLength: 1, maxLength: 120, description: "The caller's order id. Verifies an unknown outcome (orders.find); must be unique per order" }),
    shippingMethod: shippingMethod(),
    recipient,
    items: s.array(orderItem, { minItems: 1 }),
    metadata: s.optional(s.record(s.string({ maxLength: 500 })))
  },
  { description: "The call's idempotency key is sent as Prodigi's idempotencyKey: a repeat answers AlreadyExists with the first order" }
);

export const ORDER_PROGRESS = ["received", "in_production", "shipped", "complete", "cancelled", "problem"] as const;

const shipment = s.object({
  id: nstr(),
  status: s.string(),
  carrier: nstr(),
  service: nstr(),
  trackingNumber: nstr(),
  trackingUrl: nstr(),
  dispatchDate: nstr()
});

export const orderObject = s.object({
  id: s.string(),
  merchantReference: nstr(),
  created: nstr(),
  /** Prodigi's own `status.stage`, unchanged. */
  stage: s.string(),
  /** Prodigi's `status.details` (downloadAssets, printReadyAssetsPrepared, allocateProductionLocation, inProduction, shipping). */
  details: s.record(s.string()),
  /** Prodigi's stage and details folded into one of a fixed set, for a lifecycle that is not Prodigi's. */
  progress: s.enum(ORDER_PROGRESS),
  issues: s.array(s.object({ errorCode: s.string(), description: nstr() })),
  shipments: s.array(shipment),
  /** The sum of Prodigi's charges for this order, when it has charged. */
  charged: s.nullable(money())
});
export type ProdigiOrder = Infer<typeof orderObject>;
export const nullableOrder = s.nullable(orderObject);

export const ordersCreateOutput = s.object({
  /** Prodigi's outcome, lower case: created, createdwithissues, alreadyexists or onhold. */
  outcome: s.enum(["created", "createdwithissues", "alreadyexists", "onhold"] as const),
  order: s.nullable(orderObject),
  /** The id of an order on hold (Prodigi answers its id but GET answers 404 until it is released). */
  orderId: nstr()
});

export const ordersGetInput = s.object({ id: str() });
export const ordersFindInput = s.object({ merchantReference: str() });
export const ordersFindOutput = s.object({ orders: s.array(orderObject) });

export const ordersCancelInput = s.object({ id: str() });
export const ordersCancelOutput = s.object({
  /** cancelled; notcancellable (Prodigi: ActionNotAvailable, e.g. already in production or already cancelled); failed. */
  outcome: s.enum(["cancelled", "notcancellable", "failed"] as const),
  order: s.nullable(orderObject)
});

export type ProductsGetInput = Infer<typeof productsGetInput>;
export type QuotesCreateInput = Infer<typeof quotesCreateInput>;
export type QuotesCreateOutput = Infer<typeof quotesCreateOutput>;
export type OrdersCreateInput = Infer<typeof ordersCreateInput>;
export type OrdersCreateOutput = Infer<typeof ordersCreateOutput>;
export type OrdersCancelOutput = Infer<typeof ordersCancelOutput>;
export type OrderProgress = (typeof ORDER_PROGRESS)[number];
