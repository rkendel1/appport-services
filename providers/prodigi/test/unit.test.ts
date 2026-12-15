import { test } from "node:test";
import assert from "node:assert/strict";
import { currencyExponent, progressOf, prodigiRuntime, toMoney } from "../src/index.js";
import { toOrder, toProduct } from "../src/operations.js";

test("toMoney: exact decimal to minor units, with the currency's exponent and half-up rounding", () => {
  assert.deepEqual(toMoney("12.50", "usd"), { amount: "12.50", currency: "USD", minor: 1250 });
  assert.equal(toMoney("1.005", "USD").minor, 101);
  assert.equal(toMoney("0.1", "GBP").minor, 10);
  assert.equal(toMoney("1200", "JPY").minor, 1200);
  assert.equal(currencyExponent("JPY"), 0);
  assert.equal(toMoney("19.99", "EUR").minor, 1999);
});

test("progressOf: Prodigi's stage and details folded in order of precedence", () => {
  const notStarted = { downloadAssets: "NotStarted", inProduction: "NotStarted", shipping: "NotStarted" };
  assert.equal(progressOf("InProgress", notStarted, false), "received");
  assert.equal(progressOf("InProgress", { ...notStarted, inProduction: "InProgress" }, false), "in_production");
  assert.equal(progressOf("InProgress", { ...notStarted, shipping: "Complete" }, false), "shipped");
  assert.equal(progressOf("InProgress", notStarted, true), "shipped");
  assert.equal(progressOf("InProgress", { ...notStarted, downloadAssets: "Error" }, false), "problem");
  assert.equal(progressOf("Cancelled", { ...notStarted, downloadAssets: "Error" }, false), "cancelled");
  assert.equal(progressOf("Complete", notStarted, true), "complete");
});

test("toProduct: labs listed separately are merged (most demanding area, all destinations); cm converted to inches", () => {
  const raw = {
    sku: "GLOBAL-BLP-11X14",
    productDimensions: { width: 27.94, height: 35.56, units: "cm" },
    attributes: {},
    variants: [
      { attributes: {}, shipsTo: ["AU", "CA"], printAreaSizes: { default: { horizontalResolution: 3300, verticalResolution: 4200 } } },
      { attributes: {}, shipsTo: ["US", "GB"], printAreaSizes: { default: { horizontalResolution: 3375, verticalResolution: 4275 } } }
    ]
  };
  const p = toProduct(raw, {});
  assert.equal(p.widthIn, 11);
  assert.equal(p.heightIn, 14);
  assert.deepEqual(p.match, { printAreas: [{ name: "default", width: 3375, height: 4275, required: true }], shipsTo: ["AU", "CA", "GB", "US"] });
  assert.equal(toProduct(raw, undefined).match, null);
});

test("toOrder: carrier as an object or a string; no tracking is null, not empty", () => {
  const o = toOrder({ id: "ord_1", status: { stage: "InProgress", details: {} }, shipments: [{ status: "Processing", carrier: "Royal Mail" }] });
  assert.equal(o.shipments[0]!.carrier, "Royal Mail");
  assert.equal(o.shipments[0]!.trackingUrl, null);
  assert.equal(o.charged, null);
});

test("prodigiRuntime: environment chooses the origin; http only on loopback; a trailing /v4.0 is tolerated", () => {
  assert.equal(prodigiRuntime({}).apiBase, "https://api.sandbox.prodigi.com");
  assert.equal(prodigiRuntime({ environment: "live" }).apiBase, "https://api.prodigi.com");
  assert.equal(prodigiRuntime({ apiBase: "http://127.0.0.1:9000/v4.0" }).apiBase, "http://127.0.0.1:9000");
  assert.throws(() => prodigiRuntime({ apiBase: "http://prodigi.example" }), /https/);
});
