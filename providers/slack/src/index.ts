/**
 * `@appport/slack`: Slack (Web API, Events API, interactivity) as an `appport.provider/2` provider package, with the
 * OAuth profile and inbound event adapter a host registers alongside it.
 *
 *   import slack, { slackOAuthProfile, slackEvents, SCOPES } from "@appport/slack";
 *
 * The Slack simulator is in `@appport/slack/testing`, which this entry never imports.
 */
import { slack } from "./provider.js";

export { slack, createSlackProvider, slackRuntime, SLACK_HOSTS, SLACK_PROVIDER_VERSION, type SlackConfiguration } from "./provider.js";
export { slackOAuthStrategy, slackOAuthProfile, parseSlackTokenResponse, scopesFor, BOT_ONLY_SCOPES, USER_ONLY_SCOPES, type SlackOAuthOptions, type SlackOAuthProfile } from "./oauth.js";
export { CONVERSATION_TYPE_SCOPES, SCOPES } from "./operations.js";
export { normalizeSlackEvent, slackSignature, stripSecrets, verifySlackRequest, SLACK_EVENTS, SLACK_TIMESTAMP_TOLERANCE_SECONDS, type SlackInboundPayload } from "./webhooks.js";
export { classifySlackEvent, slackEvents, type SlackEventAdapter, type SlackEventClassification, type SlackEventEnvelope } from "./events.js";
export { messageReference, slackError } from "./http.js";
export type { SlackChannel, SlackMessage, SlackUser } from "./schemas.js";

export default slack;
