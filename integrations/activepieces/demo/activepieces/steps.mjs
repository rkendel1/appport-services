/** Small builders for Activepieces flow JSON: what the editor stores when a person adds a step. */
const at = () => new Date().toISOString();
const manual = (input) => Object.fromEntries(Object.keys(input).map((key) => [key, { type: "MANUAL" }]));

export const chain = (...steps) => steps.reduceRight((next, step) => ({ ...step, ...(next ? { nextAction: next } : {}) }), undefined);

export const trigger = (versionOf, { displayName, pieceName, triggerName, input, schemas = {} }, ...steps) => ({
  name: "trigger", type: "PIECE_TRIGGER", valid: true, displayName, lastUpdatedDate: at(), nextAction: chain(...steps),
  settings: { pieceName, pieceVersion: versionOf(pieceName), triggerName, input, propertySettings: { ...manual(input), ...schemas } },
});

export const piece = (versionOf) => (name, displayName, pieceName, actionName, input, { schemas = {}, carryOn = false } = {}) => ({
  name, type: "PIECE", valid: true, displayName, lastUpdatedDate: at(),
  settings: {
    pieceName, pieceVersion: versionOf(pieceName), actionName, input, propertySettings: { ...manual(input), ...schemas },
    errorHandlingOptions: { continueOnFailure: { value: carryOn }, retryOnFailure: { value: false } },
  },
});

export const code = (name, displayName, source, input) => ({
  name, type: "CODE", valid: true, displayName, lastUpdatedDate: at(),
  settings: { input, sourceCode: { packageJson: "{}", code: source }, errorHandlingOptions: { continueOnFailure: { value: false }, retryOnFailure: { value: false } } },
});

/** `branches`: `[name, [value, expected], ...steps]`, taken when the value is exactly the expected text; the last, with `null`, otherwise. */
export const router = (name, displayName, ...branches) => ({
  name, type: "ROUTER", valid: true, displayName, lastUpdatedDate: at(),
  settings: {
    executionType: "EXECUTE_FIRST_MATCH",
    branches: branches.map(([branchName, test]) => (test
      ? { branchName, branchType: "CONDITION", conditions: [[{ operator: "TEXT_EXACTLY_MATCHES", firstValue: test[0], secondValue: test[1], caseSensitive: true }]] }
      : { branchName, branchType: "FALLBACK" })),
  },
  children: branches.map(([, , ...steps]) => chain(...steps) ?? null),
});
