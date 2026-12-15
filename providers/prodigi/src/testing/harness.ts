/**
 * A minimal in-process host for the Prodigi provider: `instantiateProvider` + `createApplication` with a memory call
 * recorder and idempotency store, and one connection for every call. It runs the operations exactly as a host would
 * (validation, authorization, idempotency-key requirement, the effect lifecycle), for tests and local use.
 */
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, MemoryProviderConnection, type AppPortApplication, type ProviderConnection, type ProviderHttpRequest } from "@appport/core";
import { prodigi, PRODIGI_API_KEY_STRATEGY, type ProdigiConfiguration } from "../provider.js";
import type { ProdigiSimulator } from "./simulator.js";

/** An error answer from the harness: the AppPort error the host returned. */
export class ProdigiCallError extends Error {
  readonly code: string;
  readonly details: Record<string, any>;
  constructor(error: { code: string; message: string; details?: Record<string, any> }) {
    super(`${error.code}: ${error.message}`);
    this.name = "ProdigiCallError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
  /** `details.providerError` of a provider failure: `{ outcome, retryable, status?, providerCode? }`. */
  get providerError(): Record<string, any> | undefined {
    return this.details.providerError;
  }
}

/** A connection that sends every request to the simulator with its key (or another). */
export function simulatorConnection(simulator: ProdigiSimulator, options: { key?: string; id?: string } = {}): MemoryProviderConnection {
  return new MemoryProviderConnection({
    id: options.id ?? "prodigi-simulator",
    strategy: PRODIGI_API_KEY_STRATEGY,
    credential: options.key ?? simulator.apiKey,
    respond: (request: ProviderHttpRequest) => simulator.fetch(request)
  });
}

export interface ProdigiHarness {
  readonly application: AppPortApplication;
  readonly recorder: MemoryExternalCallRecorder;
  /** Invokes `prodigi.<operation>` (the prefix may be left out); answers its output or throws `ProdigiCallError`. */
  invoke<T = any>(capability: string, input: unknown, options?: { idempotencyKey?: string; requestId?: string }): Promise<T>;
}

/** Starts the provider and hosts it, with `connection` for every call. */
export async function createProdigiHarness(options: { connection: ProviderConnection; config?: ProdigiConfiguration; permissions?: readonly string[] }): Promise<ProdigiHarness> {
  const instance = await prodigi.start({ name: "prodigi", config: options.config ?? {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "dev.appport.prodigi-harness", name: "Prodigi harness", version: "1.0.0" },
    capabilities: instantiateProvider(prodigi, instance, { name: "prodigi", recorder, connection: () => options.connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore()
  });
  const permissions = options.permissions ?? [...new Set(prodigi.capabilities.flatMap((capability) => capability.options.authorization ?? []))];
  return {
    application,
    recorder,
    async invoke(capability, input, call = {}) {
      const name = capability.startsWith("prodigi.") ? capability : `prodigi.${capability}`;
      const response = await application.handleRequest(
        { ...createRequest({ requestId: call.requestId ?? newRequestId(), capability: { name, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
        { session: { id: "ses_prodigi_harness", applicationId: "dev.appport.prodigi-harness", createdAt: new Date().toISOString(), principal: { id: "prodigi-harness", type: "service" }, permissions: [...permissions] } }
      );
      if (response.ok) return (response as { output: any }).output;
      throw new ProdigiCallError((response as { error: { code: string; message: string; details?: Record<string, any> } }).error);
    }
  };
}
