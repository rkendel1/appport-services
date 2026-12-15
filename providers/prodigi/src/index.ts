/**
 * `@appport/prodigi`: Prodigi's Print API as an `appport.provider/2` provider package (RFC 0001).
 *
 *   import prodigi from "@appport/prodigi";               // the provider definition (also `{ prodigi }`)
 *
 * The simulator and test helpers are in `@appport/prodigi/testing`, which this entry never imports.
 */
import { prodigi } from "./provider.js";

export { prodigi, prodigiRuntime, PRODIGI_API_KEY_STRATEGY, type ProdigiConfiguration } from "./provider.js";
export { toMoney, progressOf, currencyExponent } from "./operations.js";
export { PRODIGI_API_BASES } from "./http.js";
export { localInvoker, ProdigiInvokeError, type LocalInvokerOptions, type ProdigiInvoker, type HttpFetch } from "./local.js";
export {
  ORDER_PROGRESS,
  SHIPPING_METHODS,
  type ProdigiMoney,
  type ProdigiOrder,
  type ProdigiProduct,
  type ProdigiQuote,
  type OrderProgress,
  type OrdersCreateInput,
  type OrdersCreateOutput,
  type OrdersCancelOutput,
  type ProductsGetInput,
  type QuotesCreateInput,
  type QuotesCreateOutput
} from "./schemas.js";

export default prodigi;
export { PRODIGI_EVIDENCE } from "./evidence.js";
