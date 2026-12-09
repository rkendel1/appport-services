/**
 * `@appport/google-calendar/testing`: the Google simulator and an in-process harness. For tests and local development
 * only: the main entry never imports this module.
 */
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, MemoryProviderConnection, type AppPortApplication, type ProviderHttpRequest } from "@appport/core";

import { googleCalendar, googleOAuthStrategy } from "../provider.js";
import type { GoogleSimulator } from "./simulator.js";

export { GoogleSimulator, READONLY, EVENTS, type GoogleSimulatorOptions, type SimulatorFault, type SimulatorRequest } from "./simulator.js";

/** An error answer from the harness: the AppPort error the host returned. */
export class GoogleCalendarCallError extends Error {
  readonly code: string;
  readonly details: Record<string, any>;
  constructor(error: { code: string; message: string; details?: Record<string, any> }) {
    super(`${error.code}: ${error.message}`);
    this.name = "GoogleCalendarCallError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
}

/** A connection that sends every request to the simulator with `accessToken` attached as a Bearer token. */
export function simulatorConnection(simulator: GoogleSimulator, accessToken: string): MemoryProviderConnection {
  return new MemoryProviderConnection({
    id: "googlecalendar-simulator",
    owner: { person: "simulated-person" },
    strategy: googleOAuthStrategy(),
    credential: accessToken,
    respond: (request: ProviderHttpRequest) => simulator.fetch({ ...request, url: request.url.replace("https://www.googleapis.com", simulator.origin) })
  });
}

export interface GoogleCalendarHarness {
  readonly application: AppPortApplication;
  readonly recorder: MemoryExternalCallRecorder;
  invoke<T = any>(capability: string, input: unknown, options?: { idempotencyKey?: string; permissions?: readonly string[] }): Promise<T>;
}

/** Hosts the provider in process with one connection for every call (no OAuth: give a token the simulator issued). */
export async function createGoogleCalendarHarness(options: { connection: MemoryProviderConnection; permissions?: readonly string[] }): Promise<GoogleCalendarHarness> {
  const instance = await googleCalendar.start({ name: "googlecalendar", config: {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "dev.appport.googlecalendar-harness", name: "Google Calendar harness", version: "1.0.0" },
    capabilities: instantiateProvider(googleCalendar, instance, { name: "googlecalendar", recorder, connection: () => options.connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore()
  });
  const all = options.permissions ?? ["googlecalendar.read", "googlecalendar.write"];
  return {
    application,
    recorder,
    async invoke(capability, input, call = {}) {
      const name = capability.startsWith("googlecalendar.") ? capability : `googlecalendar.${capability}`;
      const response = await application.handleRequest(
        { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
        { session: { id: "ses_gcal_harness", applicationId: "dev.appport.googlecalendar-harness", createdAt: new Date().toISOString(), principal: { id: "gcal-harness", type: "service" }, permissions: [...(call.permissions ?? all)] } }
      );
      if (response.ok) return (response as { output: any }).output;
      throw new GoogleCalendarCallError((response as { error: { code: string; message: string; details?: Record<string, any> } }).error);
    }
  };
}

/** Runs the OAuth code grant against the simulator directly (for package tests): answers an access token. */
export async function simulatorAccessToken(simulator: GoogleSimulator, scopes: readonly string[]): Promise<string> {
  const verifier = "v".repeat(43);
  const { createHash } = await import("node:crypto");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(simulator.oauth.authorizeUrl);
  url.search = new URLSearchParams({ client_id: simulator.clientId, response_type: "code", redirect_uri: "http://127.0.0.1/cb", scope: scopes.join(" "), state: "s", code_challenge: challenge, code_challenge_method: "S256", access_type: "offline" }).toString();
  const { code } = simulator.consent(url.toString());
  const answer = await simulator.fetch({ url: simulator.oauth.tokenUrl, method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: code!, redirect_uri: "http://127.0.0.1/cb", code_verifier: verifier, client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() });
  const body = (await answer.json()) as { access_token: string };
  return body.access_token;
}
