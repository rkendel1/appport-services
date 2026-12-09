/**
 * `@appport/microsoft-calendar/testing`: the Graph simulator and an in-process harness. For tests and local
 * development only: the main entry never imports this module. Results against the simulator are simulator evidence,
 * not evidence about Microsoft Graph.
 */
import { createHash } from "node:crypto";
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, MemoryProviderConnection, type AppPortApplication, type ProviderHttpRequest } from "@appport/core";

import { microsoftCalendar, microsoftOAuthStrategy } from "../provider.js";
import { DEFAULT_API_BASE } from "../http.js";
import type { GraphSimulator } from "./simulator.js";

export { GraphSimulator, PERMISSION, type GraphSimulatorOptions, type SimulatorFault, type SimulatorRequest, type Validator, type Deliver } from "./simulator.js";

export class MicrosoftCalendarCallError extends Error {
  readonly code: string;
  readonly details: Record<string, any>;
  constructor(error: { code: string; message: string; details?: Record<string, any> }) {
    super(`${error.code}: ${error.message}`);
    this.name = "MicrosoftCalendarCallError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
}

/** A connection that sends every request to the simulator with `accessToken` attached as a Bearer token. */
export function simulatorConnection(simulator: GraphSimulator, accessToken: string): MemoryProviderConnection {
  return new MemoryProviderConnection({
    id: "microsoftcalendar-simulator",
    owner: { person: "simulated-person" },
    strategy: microsoftOAuthStrategy({ tenant: simulator.tenant }),
    credential: accessToken,
    respond: (request: ProviderHttpRequest) => simulator.fetch({ ...request, url: request.url.replace(DEFAULT_API_BASE, simulator.origin) })
  });
}

export interface MicrosoftCalendarHarness {
  readonly application: AppPortApplication;
  readonly recorder: MemoryExternalCallRecorder;
  invoke<T = any>(capability: string, input: unknown, options?: { idempotencyKey?: string; permissions?: readonly string[] }): Promise<T>;
}

export async function createMicrosoftCalendarHarness(options: { connection: MemoryProviderConnection; permissions?: readonly string[] }): Promise<MicrosoftCalendarHarness> {
  const instance = await microsoftCalendar.start({ name: "microsoftcalendar", config: {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "dev.appport.microsoftcalendar-harness", name: "Outlook Calendar harness", version: "1.0.0" },
    capabilities: instantiateProvider(microsoftCalendar, instance, { name: "microsoftcalendar", recorder, connection: () => options.connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore()
  });
  const all = options.permissions ?? ["microsoftcalendar.read", "microsoftcalendar.write"];
  return {
    application,
    recorder,
    async invoke(capability, input, call = {}) {
      const name = capability.startsWith("microsoftcalendar.") ? capability : `microsoftcalendar.${capability}`;
      const response = await application.handleRequest(
        { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
        { session: { id: "ses_mcal_harness", applicationId: "dev.appport.microsoftcalendar-harness", createdAt: new Date().toISOString(), principal: { id: "mcal-harness", type: "service" }, permissions: [...(call.permissions ?? all)] } }
      );
      if (response.ok) return (response as { output: any }).output;
      throw new MicrosoftCalendarCallError((response as { error: { code: string; message: string; details?: Record<string, any> } }).error);
    }
  };
}

/** Runs the authorization-code grant against the simulator directly (for package tests): answers the token response. */
export async function simulatorTokens(simulator: GraphSimulator, scopes: readonly string[], grant?: readonly string[]): Promise<{ access_token: string; refresh_token?: string; scope: string }> {
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const strategy = microsoftOAuthStrategy({ tenant: simulator.tenant, authority: simulator.origin });
  const url = new URL(strategy.authorizeUrl);
  url.search = new URLSearchParams({ client_id: simulator.clientId, response_type: "code", redirect_uri: "http://127.0.0.1/cb", scope: scopes.join(" "), state: "s", code_challenge: challenge, code_challenge_method: "S256" }).toString();
  const { code } = simulator.consent(url.toString(), grant ? { grant } : {});
  const answer = await simulator.fetch({ url: strategy.tokenUrl, method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: code!, redirect_uri: "http://127.0.0.1/cb", code_verifier: verifier, client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() });
  return (await answer.json()) as { access_token: string; refresh_token?: string; scope: string };
}

export async function simulatorAccessToken(simulator: GraphSimulator, scopes: readonly string[]): Promise<string> {
  return (await simulatorTokens(simulator, scopes)).access_token;
}
