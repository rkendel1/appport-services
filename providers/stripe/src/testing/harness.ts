/**
 * A minimal in-process host for the Stripe provider: `instantiateProvider` + `createApplication` with a memory
 * call recorder and idempotency store, and one connection for every call. It runs the operations exactly as a host
 * would (validation, authorization, idempotency-key requirement, the effect lifecycle), for tests and local use.
 */
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, MemoryProviderConnection, type AppPortApplication, type ProviderConnection, type ProviderHttpRequest } from "@appport/core";
import { stripe, STRIPE_API_KEY_STRATEGY, type StripeConfiguration } from "../provider.js";
import type { StripeSimulator } from "./simulator.js";

/** An error answer from the harness: the AppPort error the host returned. */
export class StripeCallError extends Error {
  readonly code: string;
  readonly details: Record<string, any>;
  constructor(error: { code: string; message: string; details?: Record<string, any> }) {
    super(`${error.code}: ${error.message}`);
    this.name = "StripeCallError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
  /** `details.providerError` of a provider failure: `{ outcome, retryable, status?, providerCode?, retryAfterMs? }`. */
  get providerError(): Record<string, any> | undefined {
    return this.details.providerError;
  }
}

/** A connection that sends every request to the simulator with one of its keys (default: the test secret key). */
export function simulatorConnection(simulator: StripeSimulator, options: { key?: string; id?: string } = {}): MemoryProviderConnection {
  return new MemoryProviderConnection({
    id: options.id ?? "stripe-simulator",
    strategy: STRIPE_API_KEY_STRATEGY,
    credential: options.key ?? simulator.secretKey,
    respond: (request: ProviderHttpRequest) => simulator.fetch(request)
  });
}

export interface StripeHarness {
  readonly application: AppPortApplication;
  readonly recorder: MemoryExternalCallRecorder;
  /** Invokes `stripe.<operation>` (the `stripe.` prefix may be left out); answers its output or throws `StripeCallError`. */
  invoke<T = any>(capability: string, input: unknown, options?: { idempotencyKey?: string; requestId?: string }): Promise<T>;
}

/** Starts the provider and hosts it, with `connection` for every call. */
export async function createStripeHarness(options: { connection: ProviderConnection; config?: StripeConfiguration; permissions?: readonly string[] }): Promise<StripeHarness> {
  const instance = await stripe.start({ name: "stripe", config: options.config ?? {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "dev.appport.stripe-harness", name: "Stripe harness", version: "1.0.0" },
    capabilities: instantiateProvider(stripe, instance, { name: "stripe", recorder, connection: () => options.connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore()
  });
  const permissions = options.permissions ?? [...new Set(stripe.capabilities.flatMap((capability) => capability.options.authorization ?? []))];
  return {
    application,
    recorder,
    async invoke(capability, input, call = {}) {
      const name = capability.startsWith("stripe.") ? capability : `stripe.${capability}`;
      const response = await application.handleRequest(
        { ...createRequest({ requestId: call.requestId ?? newRequestId(), capability: { name, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
        { session: { id: "ses_stripe_harness", applicationId: "dev.appport.stripe-harness", createdAt: new Date().toISOString(), principal: { id: "stripe-harness", type: "service" }, permissions: [...permissions] } }
      );
      if (response.ok) return (response as { output: any }).output;
      throw new StripeCallError((response as { error: { code: string; message: string; details?: Record<string, any> } }).error);
    }
  };
}
