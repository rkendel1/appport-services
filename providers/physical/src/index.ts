export { physical, default, PHYSICAL_CAPABILITIES, PHYSICAL_CREDENTIALS, PHYSICAL_PROVIDER_VERSION, type PhysicalRuntime } from "./provider.js";
export { physicalConfiguration, type PhysicalConfiguration, type ConnectionConfiguration, type ResourceConfiguration } from "./config.js";
export * from "./contract.js";
export { invocationId } from "./invocation.js";
export { parseIdentifier, nfcIdentifier, ndefIdentifier, newTagToken, tagUrl, type Identifier } from "./identity.js";
export { physicalClient, type Invoke, type PhysicalClient } from "./client.js";
