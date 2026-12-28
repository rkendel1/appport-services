/** Writing physical configuration from Home Assistant: `@appport/physical/homeassistant`. */
export { buildSnapshot, differs, type HomeAssistantData, type SnapshotOptions, type SnapshotReport } from "./snapshot.js";
export { HomeAssistantRefused, readHomeAssistant, type ReadOptions } from "./read.js";
export { selectorSchema, type JsonSchema, type Translated } from "./selectors.js";
