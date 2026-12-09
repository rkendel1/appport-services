/**
 * Connection lifecycle: every connection is in exactly one state, and changes state only through the
 * transitions below. The table is the authority; `transition` refuses anything it does not list.
 *
 *   pending_authorization   an OAuth authorization was started and its callback has not completed
 *   connected               a credential is in custody; no provider call has succeeded with it yet
 *   active                  a provider call succeeded with the current credential
 *   expired                 the access credential expired and cannot be renewed without the person
 *                           (no refresh token); calls are refused until reauthorization
 *   reauthorization_required the provider rejected the credential or its renewal (revoked at the provider,
 *                           invalid_grant, consent withdrawn); calls are refused until reauthorization
 *   failed                  the authorization did not complete (denied consent, bad callback, scope expansion,
 *                           exchange failure, authorization window elapsed)
 *   disabled                an administrator suspended it; the credential is kept; calls are refused
 *   revoked                 terminal: the credential was removed from custody (and revoked at the provider
 *                           where it supports revocation)
 *
 * Only `connected` and `active` connections are usable. Default deny: every other state refuses a call
 * before any credential is read.
 */
export const CONNECTION_STATES = [
  'pending_authorization',
  'connected',
  'active',
  'expired',
  'reauthorization_required',
  'failed',
  'disabled',
  'revoked',
] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];

export type ConnectionEvent =
  /** OAuth callback exchanged the code and stored the credential. */
  | 'authorization_completed'
  /** OAuth callback failed (consent denied, invalid code, scope expansion, token endpoint error) or the window elapsed. */
  | 'authorization_failed'
  /** A provider call succeeded with the current credential. */
  | 'call_succeeded'
  /** A renewal succeeded and stored a new access credential. */
  | 'refreshed'
  /** The access credential is past its expiry and the connection holds no refresh token. */
  | 'credential_expired'
  /** The provider rejected the credential or its renewal (401 after renewal, invalid_grant). */
  | 'credential_rejected'
  /** A new authorization was started for an existing connection (same id, same scopes unless asked). */
  | 'reauthorization_started'
  /** A new API key was stored for an existing connection. */
  | 'credential_replaced'
  | 'disabled'
  | 'enabled'
  | 'revoked';

const USABLE: ReadonlySet<ConnectionState> = new Set(['connected', 'active']);
const RECOVERABLE: readonly ConnectionState[] = ['connected', 'active', 'expired', 'reauthorization_required', 'failed'];

const TABLE: Readonly<Record<ConnectionEvent, Readonly<Partial<Record<ConnectionState, ConnectionState>>>>> = {
  authorization_completed: { pending_authorization: 'connected' },
  authorization_failed: { pending_authorization: 'failed' },
  call_succeeded: { connected: 'active', active: 'active' },
  refreshed: { connected: 'connected', active: 'active', expired: 'connected' },
  credential_expired: { connected: 'expired', active: 'expired' },
  credential_rejected: { connected: 'reauthorization_required', active: 'reauthorization_required', expired: 'reauthorization_required' },
  // Only from states whose credential is unusable: reauthorizing a working connection would replace its
  // refresh token with a pending verifier, and an abandoned consent screen would leave it broken and
  // its old grant dangling at the provider. To change a working connection's scopes, revoke and connect.
  reauthorization_started: { expired: 'pending_authorization', reauthorization_required: 'pending_authorization', failed: 'pending_authorization', pending_authorization: 'pending_authorization' },
  credential_replaced: Object.fromEntries(RECOVERABLE.map((state) => [state, 'connected'])),
  disabled: Object.fromEntries(RECOVERABLE.filter((state) => state !== 'failed').map((state) => [state, 'disabled'])),
  enabled: { disabled: 'connected' },
  revoked: Object.fromEntries(CONNECTION_STATES.filter((state) => state !== 'revoked').map((state) => [state, 'revoked'])),
};

/** The state after `event`, or null when the transition is not allowed from `from`. */
export function nextState(from: ConnectionState, event: ConnectionEvent): ConnectionState | null {
  return TABLE[event]?.[from] ?? null;
}

/** Whether a call may use a connection in this state. */
export function isUsable(state: ConnectionState): boolean {
  return USABLE.has(state);
}

/** Every allowed transition, for documentation and tests. */
export function transitionTable(): ReadonlyArray<{ readonly from: ConnectionState; readonly event: ConnectionEvent; readonly to: ConnectionState }> {
  const rows: { from: ConnectionState; event: ConnectionEvent; to: ConnectionState }[] = [];
  for (const [event, edges] of Object.entries(TABLE) as [ConnectionEvent, Partial<Record<ConnectionState, ConnectionState>>][]) {
    for (const [from, to] of Object.entries(edges) as [ConnectionState, ConnectionState][]) rows.push({ from, event, to });
  }
  return rows;
}
