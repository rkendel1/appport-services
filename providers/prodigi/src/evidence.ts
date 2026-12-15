/**
 * What Prodigi's v4 API offers, and how far each part has been verified, for an application's capability matrix
 * (the `capabilities` record of @feltdb/commerce's `appportFulfillment`). Evidence levels:
 * VERIFIED (observed against Prodigi's sandbox), IMPLEMENTED (built and tested against the simulator, not observed at
 * Prodigi), UNVERIFIED (Prodigi states it; not confirmable by us), UNAVAILABLE (not in the API).
 *
 * Sandbox runs: 2026-12-14 and 2026-12-15 (test/sandbox.test.ts; Color Anything's docs/print-fulfillment/api-test-log.md).
 */
const DOCS = "https://www.prodigi.com/print-api/docs/reference/";
const SANDBOX = "Prodigi sandbox, 2026-12-14/15";

type Evidence = "VERIFIED" | "IMPLEMENTED" | "BLOCKED" | "UNAVAILABLE" | "UNVERIFIED";
const rec = (note: string, evidence: Evidence = "IMPLEMENTED", usable = true) => ({ usable, evidence, note, source: DOCS });

export const PRODIGI_EVIDENCE = Object.freeze({
  catalog: rec("v4 has no catalog listing endpoint; the application chooses SKUs and checks each with prodigi.products.get.", "UNAVAILABLE", false),
  productDetails: rec(`prodigi.products.get: print areas, size, attributes and shipsTo, variants merged across labs. ${SANDBOX}.`, "VERIFIED"),
  artworkUpload: rec("Assets are a public URL Prodigi downloads; the application hosts a short-lived presigned URL. Accepted in sandbox orders; the download itself was not observed."),
  privateArtwork: rec("Prodigi states images are processed only to fulfil orders; its privacy pages give different retention periods (45 days, 30 days, ~2 weeks). Not independently confirmable.", "UNVERIFIED"),
  singleOrders: rec(`One copy, no minimum. ${SANDBOX}.`, "VERIFIED"),
  preview: rec("No mockup endpoint in v4; preview from the application's own render.", "UNAVAILABLE", false),
  quote: rec(`prodigi.quotes.create: item, shipping and tax per method with the fulfilment country. Sandbox prices may differ from live. ${SANDBOX}.`, "VERIFIED"),
  shippingEstimate: rec("Shipping cost per method from the quote; no transit-time estimate in the API."),
  tax: rec("Quote tax is what Prodigi charges the merchant; US quotes carry UsSalesTaxWarning. Customer sales tax is the application's to collect."),
  submitOrder: rec(`prodigi.orders.create. ${SANDBOX}: ord_1221661 and ord_1221715–ord_1221719, all cancelled.`, "VERIFIED"),
  idempotentSubmit: rec(`A repeat create with the same idempotencyKey answers alreadyexists with the same order. ${SANDBOX}.`, "VERIFIED"),
  orderStatus: rec(`prodigi.orders.get and prodigi.orders.find (exact merchant reference). ${SANDBOX}.`, "VERIFIED"),
  tracking: rec("shipments[] with carrier, tracking number and URL, dispatch date. The sandbox never ships, so not observed."),
  cancel: rec(`prodigi.orders.cancel: Cancelled, then notcancellable. ${SANDBOX}.`, "VERIFIED"),
  statusCallbacks: rec("Prodigi's CloudEvents callbacks are unsigned; this provider offers polling (orders.get) only.", "IMPLEMENTED", false),
  whiteLabel: rec("Prodigi states packaging carries no Prodigi branding and no cost prices. Needs a physical sample to confirm.", "UNVERIFIED"),
});
