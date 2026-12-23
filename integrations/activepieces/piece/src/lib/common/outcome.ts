import { json } from './json';

function fromResponse({ response, requestId }: { response: unknown; requestId: string }): AppPortOutcome {
  if (!json.isRecord(response) || response['type'] !== 'response' || typeof response['ok'] !== 'boolean') {
    return noAnswer({ requestId, message: 'The application sent no valid AppPort answer.' });
  }
  const decision = json.isRecord(response['authorizationDecision']) ? response['authorizationDecision'] : undefined;
  if (response['ok']) {
    return { outcome: 'succeeded', requestId, output: response['output'], decision };
  }
  const error = json.record(response['error']);
  const code = json.text(error['code']) ?? '';
  const details = json.isRecord(error['details']) ? error['details'] : undefined;
  const reason = json.text(details?.['reason']);
  return {
    outcome: classify({ code, reason }),
    requestId: json.text(details?.['requestId']) ?? json.text(details?.['callId']) ?? requestId,
    error: { code: code || 'NO_ANSWER', message: json.text(error['message']) ?? 'No reason was given.', details },
    decision,
  };
}

function classify({ code, reason }: { code: string; reason: string | undefined }): 'rejected' | 'failed' | 'unknown' {
  if (reason !== undefined && UNKNOWN_REASONS.includes(reason)) {
    return 'unknown';
  }
  if (!STANDARD_CODES.includes(code) && !EXTENSION_CODE.test(code)) {
    return 'unknown';
  }
  const standardCode = code.slice(code.lastIndexOf('.') + 1);
  if (UNKNOWN_CODES.includes(standardCode)) {
    return 'unknown';
  }
  return REJECTING_CODES.includes(standardCode) ? 'rejected' : 'failed';
}

function noAnswer({ requestId, message }: { requestId: string; message: string }): AppPortOutcome {
  return { outcome: 'unknown', requestId, error: { code: 'NO_ANSWER', message, details: undefined }, decision: undefined };
}

function notSent({ requestId, message }: { requestId: string; message: string }): AppPortOutcome {
  return { outcome: 'failed', requestId, error: { code: 'NOT_SENT', message, details: undefined }, decision: undefined };
}

function describe({ outcome, capabilityId }: { outcome: AppPortFailure; capabilityId: string }): string {
  const { code, message } = outcome.error;
  const reason = json.text(outcome.error.details?.['reason']);
  const cause = `${code}${reason === undefined ? '' : ` (${reason})`}: ${message}`;
  const headlines = {
    rejected: `The application refused ${capabilityId}, and nothing was changed.`,
    failed: `${capabilityId} failed, and nothing was changed.`,
    unknown: `It is not known whether ${capabilityId} took effect. Do not repeat it before checking.`,
  };
  return `${headlines[outcome.outcome]} ${cause} [request ${outcome.requestId}]`;
}

const UNKNOWN_REASONS = ['EFFECT_OUTCOME_UNKNOWN', 'IDEMPOTENCY_OUTCOME_UNKNOWN'];
const UNKNOWN_CODES = ['TIMEOUT', 'CANCELLED'];
const REJECTING_CODES = [
  'INVALID_PROTOCOL',
  'UNSUPPORTED_VERSION',
  'INVALID_REQUEST',
  'INVALID_INPUT',
  'UNKNOWN_CAPABILITY',
  'UNSUPPORTED_CAPABILITY_VERSION',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
  'NO_COMPATIBLE_MATERIALIZATION',
];
const STANDARD_CODES = [...REJECTING_CODES, ...UNKNOWN_CODES, 'STREAM_ERROR', 'INTERNAL_ERROR'];
const EXTENSION_CODE = /^[a-z][a-z0-9]*(\.[a-z0-9]+)*\.[A-Z][A-Z0-9_]*$/;

export const appportOutcome = { fromResponse, noAnswer, notSent, describe };

export type AppPortSuccess = {
  outcome: 'succeeded';
  requestId: string;
  output: unknown;
  decision: Record<string, unknown> | undefined;
};

export type AppPortFailure = {
  outcome: 'rejected' | 'failed' | 'unknown';
  requestId: string;
  error: { code: string; message: string; details: Record<string, unknown> | undefined };
  decision: Record<string, unknown> | undefined;
};

export type AppPortOutcome = AppPortSuccess | AppPortFailure;
