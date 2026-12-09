/**
 * The `@appport/slack` provider definition (`appport.provider/2`).
 *
 * Connections are OAuth 2.0 grants run by the host, of two kinds (see `oauth.ts`):
 *
 *   owner `application`   a workspace installation: the app's bot token for one workspace (bot scopes)
 *   owner `person`        a person's authorization: that person's user token (user scopes)
 *
 * A host connects any number of workspaces; each connection's account is the workspace the token endpoint reported.
 * Inbound requests (Events API, interactivity) are verified here and classified by `slackEvents`; the host routes them.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";

import { DEFAULT_API_BASE, DEFAULT_TIMEOUT_MS, type SlackRuntime } from "./http.js";
import { capabilities } from "./operations.js";
import { slackOAuthStrategy, type SlackOAuthOptions } from "./oauth.js";
import { normalizeSlackEvent, SLACK_EVENTS, verifySlackRequest } from "./webhooks.js";

export const SLACK_PROVIDER_VERSION = "0.1.0";

/** The hosts a host must allow this provider (and its OAuth flow) to reach. */
export const SLACK_HOSTS = Object.freeze(["slack.com"]);

export const slackConfiguration = s.object({
  apiBase: s.optional(s.string({ minLength: 1, description: `Slack's origin. Default ${DEFAULT_API_BASE}` })),
  timeoutMs: s.optional(s.integer({ minimum: 100, maximum: 120_000, description: `Per-request timeout. Default ${DEFAULT_TIMEOUT_MS}` }))
});
export type SlackConfiguration = Infer<typeof slackConfiguration>;

export function slackRuntime(config: SlackConfiguration | undefined | null): SlackRuntime {
  const apiBase = config?.apiBase ?? DEFAULT_API_BASE;
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new TypeError(`Slack apiBase ${JSON.stringify(apiBase)} is not a URL`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new TypeError("Slack apiBase must be https (http only on loopback, for a local simulator)");
  return Object.freeze({ apiBase: url.origin, timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS });
}

export function createSlackProvider(options: SlackOAuthOptions = {}): ProviderDefinition<SlackConfiguration, SlackRuntime> {
  return defineProvider<SlackConfiguration, SlackRuntime>({
    id: "slack",
    version: SLACK_PROVIDER_VERSION,
    contract: PROVIDER_CONTRACT_V2,
    description: "Slack through the Web API and Events API: workspace installations (bot) and person authorizations (user); channels, messages, threads, users and search; signed inbound events and interactions.",
    display: { name: "Slack", icon: "slack.svg", docs: "https://api.slack.com/web", category: "communication" },
    configuration: slackConfiguration,
    connections: { owners: ["application", "person"], strategies: [slackOAuthStrategy(options)] },
    capabilities,
    webhooks: {
      verify: (raw, headers, secrets, now) => verifySlackRequest(raw, headers, secrets, now),
      normalize: (event) => normalizeSlackEvent(event),
      events: SLACK_EVENTS
    },
    async start(context) {
      return { runtime: slackRuntime(context.config), health: () => ({ state: "ready" as const }) };
    }
  });
}

export const slack = createSlackProvider();
export default slack;
