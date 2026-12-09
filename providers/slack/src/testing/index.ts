/**
 * `@appport/slack/testing`: the Slack simulator and an in-process harness. For tests and local development only: the
 * main entry never imports this module. Results against the simulator are simulator evidence, not evidence about Slack.
 */
import { createRequest, newRequestId, type JsonValue } from "@appport/protocol";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, MemoryProviderConnection, type AppPortApplication, type ProviderHttpRequest } from "@appport/core";

import { slack, slackOAuthStrategy } from "../index.js";
import { DEFAULT_API_BASE } from "../http.js";
import type { SlackSimulator } from "./simulator.js";

export { SlackSimulator, type Deliver, type SimulatorFault, type SimulatorRequest, type SlackSimulatorOptions } from "./simulator.js";

export class SlackCallError extends Error {
  readonly code: string;
  readonly details: Record<string, any>;
  constructor(error: { code: string; message: string; details?: Record<string, any> }) {
    super(`${error.code}: ${error.message}`);
    this.name = "SlackCallError";
    this.code = error.code;
    this.details = error.details ?? {};
  }
}

/**
 * A connection that sends every request to the simulator with `accessToken` attached as a Bearer token. `owner`
 * `application` is a workspace installation (bot token), a person a user authorization.
 */
export function simulatorConnection(simulator: SlackSimulator, accessToken: string, owner: "application" | { person: string } = "application"): MemoryProviderConnection {
  return new MemoryProviderConnection({
    id: "slack-simulator",
    owner,
    strategy: slackOAuthStrategy(),
    credential: accessToken,
    respond: (request: ProviderHttpRequest) => simulator.fetch({ ...request, url: request.url.replace(DEFAULT_API_BASE, simulator.origin) })
  });
}

export interface SlackHarness {
  readonly application: AppPortApplication;
  readonly recorder: MemoryExternalCallRecorder;
  invoke<T = any>(capability: string, input: unknown, options?: { idempotencyKey?: string; permissions?: readonly string[] }): Promise<T>;
}

export async function createSlackHarness(options: { connection: MemoryProviderConnection; permissions?: readonly string[] }): Promise<SlackHarness> {
  const instance = await slack.start({ name: "slack", config: {}, credential: async () => null, log: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "dev.appport.slack-harness", name: "Slack harness", version: "1.0.0" },
    capabilities: instantiateProvider(slack, instance, { name: "slack", recorder, connection: () => options.connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore()
  });
  const all = options.permissions ?? ["slack.read", "slack.write"];
  return {
    application,
    recorder,
    async invoke(capability, input, call = {}) {
      const name = capability.startsWith("slack.") ? capability : `slack.${capability}`;
      const response = await application.handleRequest(
        { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as JsonValue }), ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}) },
        { session: { id: "ses_slack_harness", applicationId: "dev.appport.slack-harness", createdAt: new Date().toISOString(), principal: { id: "slack-harness", type: "service" }, permissions: [...(call.permissions ?? all)] } }
      );
      if (response.ok) return (response as { output: any }).output;
      throw new SlackCallError((response as { error: { code: string; message: string; details?: Record<string, any> } }).error);
    }
  };
}

/**
 * Installs the app into `team` (or authorizes `user`, for user scopes) directly against the simulator, as a package
 * test would without a host: answers the token response.
 */
export async function simulatorInstall(simulator: SlackSimulator, who: { team: string; user: string }, scopes: { bot?: readonly string[]; user?: readonly string[] }): Promise<Record<string, any>> {
  const url = new URL(`${simulator.origin}/oauth/v2/authorize`);
  url.search = new URLSearchParams({ client_id: simulator.clientId, redirect_uri: "http://127.0.0.1/cb", scope: (scopes.bot ?? []).join(","), user_scope: (scopes.user ?? []).join(","), state: "s" }).toString();
  const { code } = simulator.consent(url.toString(), who);
  const answer = await simulator.fetch({ url: `${simulator.origin}/api/oauth.v2.access`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: code!, redirect_uri: "http://127.0.0.1/cb", client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() });
  return (await answer.json()) as Record<string, any>;
}
