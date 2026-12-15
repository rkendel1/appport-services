/**
 * Prodigi hosted in-process by the application's own server, for a host that cannot yet call a provider capability
 * with the application's authority.
 *
 * Why it exists: FeltKit hosts this package (`feltkit({ providers })`) with credential custody, but a function calls a
 * provider capability as its caller, so a customer-facing function could only quote or order if customers held
 * `prodigi.*`, and they could then call Prodigi directly through /appport. Until the host can invoke with the
 * application's own authority, the server builds a private invoker here: the capabilities are not published anywhere,
 * run as an internal service principal, and the key comes from the server's secrets. Replace the invoker with
 * `ctx.integrations.invoke` when the host supports it; callers do not change.
 *
 * It keeps no credential in memory beyond the connection object and records no request: the recorder keeps nothing
 * (an optional `onCall` gets the capability and outcome only).
 *
 * It keeps no idempotency store of its own. The caller owns retries: its order record settles an unknown outcome
 * (orders.find by merchant reference) before sending again, and Prodigi's own idempotencyKey answers AlreadyExists to
 * a repeat. A host-side store would refuse that settled resend (it cannot see the caller's settlement) and, in
 * memory, would forget everything on restart anyway.
 */
import { createApplication, instantiateProvider, type ExternalCallRecorder, type IdempotencyStore, type ProviderConnection, type ProviderHttpRequest, type ProviderHttpResponse } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { prodigi, PRODIGI_API_KEY_STRATEGY, type ProdigiConfiguration } from "./provider.js";

export type HttpFetch = (request: ProviderHttpRequest) => Promise<ProviderHttpResponse>;
export type ProdigiInvoker = (capability: string, input: Record<string, unknown>, options?: { idempotencyKey?: string }) => Promise<unknown>;

/** An error answer, shaped as hosts report them: `code`, `message`, and `details.providerError.outcome`. */
export class ProdigiInvokeError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(error: { code: string; message: string; details?: Record<string, unknown> }) {
    super(error.message);
    this.name = "ProdigiInvokeError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
}

class KeyConnection implements ProviderConnection {
  readonly id = "prodigi-local";
  readonly owner = "application" as const;
  readonly strategy = "apiKey";
  readonly #key: string;
  readonly #fetch: HttpFetch;
  constructor(key: string, fetch: HttpFetch) {
    this.#key = key;
    this.#fetch = fetch;
  }
  fetch(request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
    return this.#fetch({ ...request, headers: { ...(request.headers ?? {}), [PRODIGI_API_KEY_STRATEGY.header!.toLowerCase()]: this.#key } });
  }
  async secret(): Promise<string> {
    throw new Error("the Prodigi key is not handed out");
  }
}

/** Remembers nothing: every call is sent (with its idempotency key, which Prodigi honours). */
const PASS_THROUGH: IdempotencyStore = {
  async get() {
    return undefined;
  },
  async set() {},
  // Every claim is granted: concurrent sends of one order are the caller's to prevent (its order record moves to
  // `submitting` in a transaction first) and Prodigi's to deduplicate.
  async claim() {
    return "claimed" as const;
  },
  async release() {}
};

export interface LocalInvokerOptions {
  apiKey: string;
  /** The server's HTTP client (e.g. FeltKit's egress-checked ctx.fetch, adapted). */
  fetch: HttpFetch;
  config?: ProdigiConfiguration;
  /** The calling application, recorded as the AppPort application id. */
  applicationId?: string;
  onCall?: (call: { capability: string; outcome: string }) => void;
}

export async function localInvoker(options: LocalInvokerOptions): Promise<ProdigiInvoker> {
  if (!options.apiKey) throw new TypeError("localInvoker needs a Prodigi API key");
  const instance = await prodigi.start({ name: "prodigi", config: options.config ?? {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const connection = new KeyConnection(options.apiKey, options.fetch);
  // Only calls in flight are held (id → capability), and only until they finish.
  const inFlight = new Map<string, string>();
  const recorder: ExternalCallRecorder = {
    async started(call) {
      inFlight.set(call.id, call.capability);
    },
    async finished(call) {
      const capability = inFlight.get(call.id) ?? "";
      inFlight.delete(call.id);
      options.onCall?.({ capability, outcome: call.outcome });
    }
  };
  const applicationId = options.applicationId ?? "prodigi-local";
  const application = createApplication({
    application: { id: applicationId, name: applicationId, version: "1.0.0" },
    capabilities: instantiateProvider(prodigi, instance, { name: "prodigi", recorder, connection: () => connection }),
    authorizer: permissionAuthorizer(),
    idempotency: PASS_THROUGH
  });
  const permissions = [...new Set(prodigi.capabilities.flatMap((c) => c.options.authorization ?? []))];
  return async (capability, input, call = {}) => {
    const response = await application.handleRequest(
      { ...createRequest({ requestId: newRequestId(), capability: { name: capability, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
      { session: { id: "ses_prodigi_local", applicationId, createdAt: new Date().toISOString(), principal: { id: `${applicationId}:fulfillment`, type: "service" }, permissions } }
    );
    if (response.ok) return (response as { output: unknown }).output;
    throw new ProdigiInvokeError((response as { error: { code: string; message: string; details?: Record<string, unknown> } }).error);
  };
}
