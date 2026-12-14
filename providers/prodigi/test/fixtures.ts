/** A complete order input. The recipient is fictional. */
export function orderInput(merchantReference: string, sku = "GLOBAL-FAP-11X14", attributes: Record<string, string> = {}) {
  return {
    merchantReference,
    shippingMethod: "Budget" as const,
    recipient: { name: "Test Recipient", address: { line1: "1 Example Street", postalOrZipCode: "94105", countryCode: "US", townOrCity: "San Francisco", stateOrCounty: "CA" } },
    items: [{ merchantReference, sku, copies: 1, sizing: "fillPrintArea" as const, attributes, assets: [{ printArea: "default", url: "https://files.example.com/print.png", md5Hash: "0123456789abcdef0123456789abcdef" }] }],
    metadata: { source: "test" }
  };
}
