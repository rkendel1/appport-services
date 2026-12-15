/**
 * An in-memory Prodigi Print API v4.0 for tests and local development. It follows the behaviour this package relies
 * on, as observed against Prodigi's sandbox (README "Evidence"):
 *
 *   - `X-API-Key` is required (401 without the right key);
 *   - GET /products/{sku} answers the product, or 404 EntityNotFound;
 *   - POST /quotes answers one quote per shipping method (or the one asked for), with decimal-string costs;
 *   - POST /orders with an `idempotencyKey` seen before answers AlreadyExists with the first order;
 *   - GET /orders/{id}, GET /orders?merchantReferences=;
 *   - POST /orders/{id}/actions/cancel answers Cancelled once, then ActionNotAvailable (also once in production).
 *
 * It is NOT Prodigi: prices are a formula, every product ships everywhere it lists, and nothing is made.
 */
type Obj = Record<string, any>;

export interface SimulatorRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

/** A fault for the next matching request. */
export type SimulatorFault =
  | { readonly kind: "status"; readonly status: number; readonly body?: Obj; readonly match?: RegExp }
  /** Prodigi acts on the request, then the answer is lost: the outcome is unknown to the caller. */
  | { readonly kind: "lost-after-effect"; readonly match?: RegExp }
  /** The request never reaches Prodigi. */
  | { readonly kind: "unreachable"; readonly match?: RegExp };

export interface SimulatedProduct {
  readonly sku: string;
  readonly description?: string;
  readonly dimensions: { width: number; height: number; units: "in" | "cm" | "mm" };
  readonly attributes: Record<string, string[]>;
  /** One entry per variant (and per lab): its attributes, destinations and print area in pixels. */
  readonly variants: ReadonlyArray<{ attributes: Record<string, string>; shipsTo: string[]; area: [number, number] }>;
  /** Cost of one item, in the quote currency's major unit. */
  readonly cost: number;
  readonly fulfillmentCountry?: string;
}

const EVERYWHERE = ["US", "CA", "GB", "AU", "IE", "DE", "FR", "NL"];

/**
 * Default products. The mug's and the phone case's dimensions, attributes and print areas are those Prodigi's sandbox
 * answered (2026-12); the print and canvas use their size at 300 ppi. Costs are made up.
 */
export const SANDBOX_PRODUCTS: readonly SimulatedProduct[] = Object.freeze<SimulatedProduct[]>([
  { sku: "GLOBAL-FAP-11X14", description: "Hahnemühle German Etching, 11x14", dimensions: { width: 11, height: 14, units: "in" }, attributes: {}, variants: [{ attributes: {}, shipsTo: EVERYWHERE, area: [3300, 4200] }], cost: 14.5, fulfillmentCountry: "US" },
  { sku: "GLOBAL-CAN-16X20", description: "Canvas, 16x20", dimensions: { width: 16, height: 20, units: "in" }, attributes: { wrap: ["Black", "ImageWrap", "MirrorWrap", "White"] }, variants: ["Black", "ImageWrap", "MirrorWrap", "White"].map((wrap) => ({ attributes: { wrap }, shipsTo: EVERYWHERE, area: [5400, 6600] as [number, number] })), cost: 38, fulfillmentCountry: "US" },
  { sku: "GLOBAL-MUG-W", description: "Mug, white, 11oz", dimensions: { width: 22.86, height: 9.483, units: "cm" }, attributes: { color: ["white"], size: ["313ml / 11oz"] }, variants: [{ attributes: { color: "white", size: "313ml / 11oz" }, shipsTo: EVERYWHERE, area: [2670, 1110] }], cost: 6.5, fulfillmentCountry: "GB" },
  { sku: "GLOBAL-TECH-IP16-CS-G", description: "iPhone 16 snap case, gloss", dimensions: { width: 4, height: 6.8, units: "in" }, attributes: { brand: ["Apple"], finish: ["gloss"], size: ["iphone 16"], style: ["Snap"] }, variants: [{ attributes: { brand: "Apple", finish: "gloss", size: "iphone 16", style: "Snap" }, shipsTo: EVERYWHERE, area: [1209, 2049] }], cost: 9, fulfillmentCountry: "US" }
]);

interface SimOrder {
  id: string;
  merchantReference: string;
  idempotencyKey: string;
  created: string;
  request: Obj;
  stage: "InProgress" | "Complete" | "Cancelled";
  details: Record<string, string>;
  shipments: Obj[];
  charges: Obj[];
}

export interface SimulatorOptions {
  apiKey?: string;
  products?: readonly SimulatedProduct[];
  /** Shipping cost per method, major unit. */
  shipping?: Partial<Record<"Budget" | "Standard" | "Express" | "Overnight", number>>;
  clock?: () => number;
}

export class ProdigiSimulator {
  readonly apiKey: string;
  readonly products = new Map<string, SimulatedProduct>();
  readonly orders = new Map<string, SimOrder>();
  /** Every request received, in order: method and path (no bodies, so no recipient details). */
  readonly requests: Array<{ method: string; path: string; status: number }> = [];
  private readonly byKey = new Map<string, string>();
  private readonly faults: SimulatorFault[] = [];
  private readonly shipping: Record<string, number>;
  private readonly clock: () => number;
  private next = 1_000_000;

  constructor(options: SimulatorOptions = {}) {
    this.apiKey = options.apiKey ?? "prodigi-simulator-key";
    for (const p of options.products ?? SANDBOX_PRODUCTS) this.products.set(p.sku, p);
    this.shipping = { Budget: 4.5, Standard: 6.95, Express: 14.95, Overnight: 29.95, ...options.shipping };
    this.clock = options.clock ?? Date.now;
  }

  /** Queues a fault for the next request whose `METHOD path` matches (or the next request). */
  fail(fault: SimulatorFault): void {
    this.faults.push(fault);
  }

  /** Moves an order along as a lab would. */
  advance(id: string, step: "production" | "shipped" | "complete" | "problem"): void {
    const o = this.orders.get(id);
    if (!o) throw new Error(`no order ${id}`);
    if (step === "problem") o.details = { ...o.details, downloadAssets: "Error" };
    if (step === "production") o.details = { ...o.details, downloadAssets: "Complete", printReadyAssetsPrepared: "Complete", allocateProductionLocation: "Complete", inProduction: "InProgress" };
    if (step === "shipped" || step === "complete") {
      o.details = { ...o.details, downloadAssets: "Complete", printReadyAssetsPrepared: "Complete", allocateProductionLocation: "Complete", inProduction: "Complete", shipping: "Complete" };
      o.shipments = [{ id: "shp_1", status: "Shipped", carrier: { name: "USPS", service: "Ground Advantage" }, dispatchDate: new Date(this.clock()).toISOString(), tracking: { number: "9400100000000000000000", url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400100000000000000000" }, items: [] }];
      const currency = "USD";
      o.charges = [{ id: "chg_1", chargeType: "Item", totalCost: { amount: "21.45", currency } }];
    }
    if (step === "complete") o.stage = "Complete";
  }

  /** The fetch a connection uses: answers as Prodigi would. */
  async fetch(request: SimulatorRequest): Promise<Response> {
    const method = (request.method ?? "GET").toUpperCase();
    const url = new URL(request.url);
    const label = `${method} ${url.pathname}`;
    const faultAt = this.faults.findIndex((f) => !f.match || f.match.test(label));
    const fault = faultAt >= 0 ? this.faults.splice(faultAt, 1)[0] : undefined;
    if (fault?.kind === "unreachable") throw new TypeError("fetch failed: ECONNREFUSED (simulated)");
    if (fault?.kind === "status") return this.reply(method, url.pathname, fault.status, fault.body ?? { outcome: "InternalServerError" });
    const answer = this.handle(method, url, request);
    if (fault?.kind === "lost-after-effect") {
      this.requests.push({ method, path: url.pathname, status: answer.status });
      throw new TypeError("fetch failed: socket hang up (simulated, after Prodigi acted)");
    }
    return this.reply(method, url.pathname, answer.status, answer.body);
  }

  private reply(method: string, path: string, status: number, body: unknown): Response {
    this.requests.push({ method, path, status });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  private view(o: SimOrder): Obj {
    return { id: o.id, created: o.created, merchantReference: o.merchantReference, status: { stage: o.stage, issues: [], details: o.details }, shipments: o.shipments, charges: o.charges, items: o.request.items, recipient: o.request.recipient, shippingMethod: o.request.shippingMethod };
  }

  private handle(method: string, url: URL, request: SimulatorRequest): { status: number; body: Obj } {
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (headers["x-api-key"] !== this.apiKey) return { status: 401, body: { statusCode: 401, statusText: "Unauthorized" } };
    const path = url.pathname.replace(/^\/v4\.0/, "");
    const body = (): Obj => {
      const raw = typeof request.body === "string" ? request.body : request.body ? new TextDecoder().decode(request.body) : "";
      return raw ? JSON.parse(raw) : {};
    };
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/products\/(.+)$/.exec(path))) {
      const p = this.products.get(decodeURIComponent(m[1]!));
      if (!p) return { status: 404, body: { outcome: "EntityNotFound" } };
      return {
        status: 200,
        body: {
          outcome: "Ok",
          product: {
            sku: p.sku,
            description: p.description ?? p.sku,
            productDimensions: p.dimensions,
            attributes: p.attributes,
            printAreas: { default: { required: true } },
            variants: p.variants.map((v) => ({ attributes: v.attributes, shipsTo: v.shipsTo, printAreaSizes: { default: { horizontalResolution: v.area[0], verticalResolution: v.area[1] } } }))
          }
        }
      };
    }
    if (method === "POST" && path === "/quotes") {
      const q = body();
      const invalid = this.validateItems(q.items ?? []);
      if (invalid) return { status: 400, body: { outcome: "ValidationFailed", failures: invalid } };
      const currency = String(q.currencyCode ?? "USD");
      const items = (q.items as Obj[]).reduce((sum, i) => sum + this.products.get(i.sku)!.cost * Number(i.copies ?? 1), 0);
      const methods = q.shippingMethod ? [q.shippingMethod] : ["Budget", "Standard", "Express"];
      const cost = (n: number) => ({ amount: n.toFixed(2), currency });
      const issues = q.destinationCountryCode === "US" ? [{ errorCode: "destinationCountryCode.UsSalesTaxWarning", description: "US sales tax is not included" }] : [];
      const from = this.products.get((q.items as Obj[])[0]!.sku)!.fulfillmentCountry ?? "US";
      return {
        status: 200,
        body: {
          outcome: issues.length ? "CreatedWithIssues" : "Created",
          issues,
          quotes: methods.map((method: string) => {
            const ship = this.shipping[method] ?? 9.95;
            return { shipmentMethod: method, costSummary: { items: cost(items), shipping: cost(ship), totalTax: cost(0), totalCost: cost(items + ship) }, shipments: [{ carrier: { name: "Carrier", service: method }, fulfillmentLocation: { countryCode: from, labCode: `${from.toLowerCase()}1` }, cost: cost(ship), items: [] }] };
          })
        }
      };
    }
    if (method === "POST" && path === "/orders") {
      const order = body();
      const invalid = this.validateItems(order.items ?? []) ?? (order.merchantReference ? null : { merchantReference: [{ code: "Required" }] });
      if (invalid) return { status: 400, body: { outcome: "ValidationFailed", failures: invalid } };
      const seen = order.idempotencyKey ? this.byKey.get(order.idempotencyKey) : undefined;
      if (seen) return { status: 200, body: { outcome: "AlreadyExists", order: this.view(this.orders.get(seen)!) } };
      const id = `ord_${this.next++}`;
      const o: SimOrder = {
        id,
        merchantReference: order.merchantReference,
        idempotencyKey: order.idempotencyKey ?? "",
        created: new Date(this.clock()).toISOString(),
        request: order,
        stage: "InProgress",
        details: { downloadAssets: "NotStarted", printReadyAssetsPrepared: "NotStarted", allocateProductionLocation: "NotStarted", inProduction: "NotStarted", shipping: "NotStarted" },
        shipments: [],
        charges: []
      };
      this.orders.set(id, o);
      if (order.idempotencyKey) this.byKey.set(order.idempotencyKey, id);
      return { status: 200, body: { outcome: "Created", order: this.view(o) } };
    }
    if (method === "GET" && path === "/orders") {
      const refs = (url.searchParams.get("merchantReferences") ?? "").split(",").filter(Boolean);
      return { status: 200, body: { outcome: "Ok", hasMore: false, nextUrl: null, orders: [...this.orders.values()].filter((o) => refs.includes(o.merchantReference)).map((o) => this.view(o)) } };
    }
    if (method === "GET" && (m = /^\/orders\/([^/]+)$/.exec(path))) {
      const o = this.orders.get(decodeURIComponent(m[1]!));
      return o ? { status: 200, body: { outcome: "Ok", order: this.view(o) } } : { status: 404, body: { outcome: "EntityNotFound" } };
    }
    if (method === "POST" && (m = /^\/orders\/([^/]+)\/actions\/cancel$/.exec(path))) {
      const o = this.orders.get(decodeURIComponent(m[1]!));
      if (!o) return { status: 404, body: { outcome: "EntityNotFound" } };
      if (o.stage !== "InProgress" || o.details.inProduction !== "NotStarted") return { status: 200, body: { outcome: "ActionNotAvailable" } };
      o.stage = "Cancelled";
      return { status: 200, body: { outcome: "Cancelled", order: this.view(o) } };
    }
    return { status: 404, body: { outcome: "EndpointDoesNotExist" } };
  }

  /** Prodigi's failures for unknown SKUs and unchosen or unknown attributes, or null. */
  private validateItems(items: Obj[]): Obj | null {
    const failures: Obj = {};
    items.forEach((item, i) => {
      const p = this.products.get(item.sku);
      if (!p) return void (failures[`items[${i}].sku`] = [{ code: "NotAValidSku" }]);
      const chosen = (item.attributes ?? {}) as Record<string, string>;
      const missing = Object.entries(p.attributes).some(([k, values]) => values.length > 1 && !(k in chosen));
      if (missing) failures[`items[${i}].attributes`] = [{ code: "MissingRequiredAttributes" }];
      else if (!p.variants.some((v) => Object.entries(chosen).every(([k, val]) => String(v.attributes[k] ?? "").toLowerCase() === String(val).toLowerCase()))) failures[`items[${i}].attributes`] = [{ code: "InvalidAttributeValue" }];
    });
    return Object.keys(failures).length ? failures : null;
  }
}
