/**
 * The integration contract, as a reusable conformance harness for a provider hosted by AppPort Services.
 *
 * It checks the invariants of docs/integrations/INTEGRATION_CONTRACT.md against the REAL integration host
 * (`createServices({ integrations })`: registry, connection lifecycle, custody, gateway, evidence, inbound webhooks) and a
 * provider package, with two stand-ins that a fixture supplies and that are named here so no result is mistaken for more
 * than it is:
 *
 *   - the external service: a provider's simulator over loopback HTTP (never the real service);
 *   - AuthBoundry: `TestAuthority` (tests/support/authority.ts), which answers the same `ServiceAuthorizer` contract the
 *     host uses in production (`AuthBoundryAuthorizer`), from grants and delegation revocations the test sets.
 *
 * A provider passes when every invariant below holds for it. The harness registers node:test tests; a fixture is the
 * only provider-specific code.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { isServiceAuthorityError, type AppPortServices, type IntegrationConnectionView, type PrincipalClaims } from '../../src/index.js';
import { TestAuthority } from './authority.js';

/** What a provider fixture gives the harness. */
export interface IntegrationContractFixture {
  /** e.g. `Google Calendar (simulator)`. */
  readonly label: string;
  /** The provider id the host registers (the capability namespace). */
  readonly provider: string;
  /** The provider contract it declares. */
  readonly contract: string;
  /** A capability that only reads, and an input that succeeds. */
  readonly read: { readonly capability: string; readonly input: unknown };
  /** A consequential capability with an idempotency key, an input builder, and the path prefix its request uses. */
  readonly write: { readonly capability: string; readonly input: (reference: string) => unknown; readonly path: string; readonly method: string };
  /** Management capabilities every caller in these tests needs (connect, read connections, revoke...). */
  readonly management: readonly string[];
  /** Host + authority with these grants (subject → capability names). */
  services(grants: Record<string, readonly string[]>): Promise<{ app: AppPortServices; authority: TestAuthority }>;
  /** Connect an account for `claims` (runs the provider's connection flow against the simulator). */
  connect(app: AppPortServices, claims: PrincipalClaims): Promise<IntegrationConnectionView>;
  /** Requests the simulator received so far (to prove a refusal happened before any request). */
  requests(): number;
  /** Requests the simulator received matching a method and path prefix (to count a write's effects). */
  effects(method: string, path: string): number;
  /** Make the next matching request fail: `failed` answers an error without acting; `lost` acts and then answers an error. */
  failNext(kind: 'failed' | 'lost', method: string, path: string): void;
  /** Inbound events: a delivery the provider's verifier accepts, and one it refuses (forged). Omit if the provider has none. */
  readonly inbound?: {
    /** Capabilities the person needs to open the provider's event channel (e.g. a watch). */
    readonly grants: readonly string[];
    register(app: AppPortServices, claims: PrincipalClaims, connection: IntegrationConnectionView): Promise<{ deliver(): Promise<unknown>; forged(): Promise<unknown>; replay(): Promise<unknown> }>;
  };
}

const person: PrincipalClaims = { principalId: 'ada', principalType: 'host_session', tenantId: 'tenant-a' };
/** An agent (EVE) acting under a delegation: the same contract, a different principal; its type grants nothing. */
const agent = (delegationId: string, runId?: string): PrincipalClaims => ({ principalId: 'eve-worker-1', principalType: 'agent', tenantId: 'tenant-a', delegationId, ...(runId ? { runId } : {}) });

const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
const refusedBy = (codes: readonly string[]) => (error: unknown) => isServiceAuthorityError(error) && codes.includes(error.code);

export function integrationContract(fixture: IntegrationContractFixture): void {
  const ns = (name: string) => `${fixture.provider}.${name}`;
  const READ = ns(fixture.read.capability);
  const WRITE = ns(fixture.write.capability);
  const invoke = <T = unknown>(app: AppPortServices, capability: string, connectionId: string, input: unknown, claims: PrincipalClaims, idempotencyKey?: string) =>
    app.invoke(capability, { connectionId, input, ...(idempotencyKey ? { idempotencyKey } : {}) }, { principal: who(app, claims) }) as Promise<T>;
  const everything = (extra: Record<string, readonly string[]> = {}) => ({ ada: [...fixture.management, READ, WRITE, 'webhooks.integrations.register', 'webhooks.receive', ...(fixture.inbound?.grants ?? []).map(ns)], [`integration:${fixture.provider}`]: ['webhooks.receive'], ...extra });

  test(`[${fixture.label}] I1 discovery: the provider and its capabilities are discoverable with identity, version, effect and typed schemas`, async () => {
    const { app } = await fixture.services(everything());
    const providers = await app.invoke('integrations.providers.read', {}, { principal: who(app, person) }) as { id: string; version: string; contract: string; capabilities: { name: string; version: number; effect: string; input: unknown; output: unknown }[] }[];
    const descriptor = providers.find((p) => p.id === fixture.provider);
    assert.ok(descriptor, 'provider listed');
    assert.equal(descriptor.contract, fixture.contract);
    assert.ok(descriptor.version, 'provider version');
    for (const name of [READ, WRITE]) {
      const capability: { name: string; version: number; effect: string; input: unknown; output: unknown } | undefined = descriptor.capabilities.find((c) => c.name === name);
      assert.ok(capability, `${name} listed`);
      assert.ok(Number.isInteger(capability.version) && capability.version >= 1, `${name} version`);
      assert.ok(capability.input && typeof capability.input === 'object', `${name} input schema`);
      assert.ok(capability.output && typeof capability.output === 'object', `${name} output schema`);
    }
    assert.equal(descriptor.capabilities.find((c) => c.name === READ)!.effect, 'observation');
    assert.equal(descriptor.capabilities.find((c) => c.name === WRITE)!.effect, 'consequential');
  });

  test(`[${fixture.label}] I2 discovery is not authority: a caller who can list the provider but holds no grant for the capability is refused before any request`, async () => {
    const { app } = await fixture.services(everything({ bob: [...fixture.management] }));
    const bob: PrincipalClaims = { ...person, principalId: 'bob' };
    const connection = await fixture.connect(app, bob);
    await app.invoke('integrations.providers.read', {}, { principal: who(app, bob) });
    const before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, bob), refusedBy(['DENIED']));
    assert.equal(fixture.requests(), before, 'no request reached the provider');
  });

  test(`[${fixture.label}] I3 an authorized call succeeds; the decision is made at the call, against the current identity and grant`, async () => {
    const { app, authority } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    const decisions = authority.requests.length;
    const result = await invoke(app, READ, connection.id, fixture.read.input, person);
    assert.ok(result && typeof result === 'object');
    const asked = authority.requests.slice(decisions).filter((r) => r.capability === READ);
    assert.equal(asked.length, 1, 'one AuthBoundry decision for the call');
    assert.equal(asked[0]!.subject.id, 'ada');
  });

  test(`[${fixture.label}] I4 stale discovery cannot bypass authorization: after the grant is withdrawn, a caller holding the earlier discovery and connection id is refused`, async () => {
    const { app, authority } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    await app.invoke('integrations.providers.read', {}, { principal: who(app, person) });
    await invoke(app, READ, connection.id, fixture.read.input, person);
    // The grant is withdrawn at the authority (AuthBoundry), nothing else changes: same discovery, same connection.
    authority.clearGrants();
    for (const capability of fixture.management) await authority.grant({ subject: 'ada', capability });
    const before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, person), refusedBy(['DENIED']));
    assert.equal(fixture.requests(), before);
  });

  test(`[${fixture.label}] I5 a revoked connection is refused for every later call, before any request; a disabled one too, and it is usable again once enabled`, async () => {
    const { app } = await fixture.services(everything({ ada: [...fixture.management, READ, WRITE, 'integrations.disable', 'integrations.enable'] }));
    const connection = await fixture.connect(app, person);
    const disabled = await app.invoke('integrations.disable', { connectionId: connection.id }, { principal: who(app, person) }) as IntegrationConnectionView;
    assert.equal(disabled.state, 'disabled');
    let before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, person), (error: unknown) => isServiceAuthorityError(error));
    assert.equal(fixture.requests(), before, 'disabled: refused before any request');
    await app.invoke('integrations.enable', { connectionId: connection.id }, { principal: who(app, person) });
    await invoke(app, READ, connection.id, fixture.read.input, person);
    const revoked = await app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(app, person) }) as IntegrationConnectionView;
    assert.equal(revoked.state, 'revoked');
    before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, person), (error: unknown) => isServiceAuthorityError(error));
    assert.equal(fixture.requests(), before, 'revoked: refused before any request');
  });

  test(`[${fixture.label}] I6 an agent (EVE) is a caller like any other: holding a grant, the discovery and a person's connection id does not let it use that person's account; it is refused before AuthBoundry is asked and before any request`, async () => {
    const delegation = `dlg_${randomUUID()}`;
    const { app, authority } = await fixture.services(everything({ 'eve-worker-1': [READ] }));
    const connection = await fixture.connect(app, person);
    await app.invoke('integrations.providers.read', {}, { principal: who(app, agent(delegation)) }).catch(() => undefined);
    const decisions = authority.requests.length;
    const before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, agent(delegation)),
      (error: unknown) => isServiceAuthorityError(error) && error.code === 'DENIED' && error.details.reason === 'connection_owner_mismatch');
    assert.equal(fixture.requests(), before, 'no request reached the provider');
    assert.equal(authority.requests.slice(decisions).filter((r) => r.subject.id === 'eve-worker-1' && r.capability === READ).length, 0, 'refused by ownership before any decision');
    // Acting for the person (a delegation from them to the agent, X1) is not part of this contract yet: see the contract's gaps.
  });

  test(`[${fixture.label}] I6b a revoked delegation refuses its holder at the next call (same decision path for every caller)`, async () => {
    const delegation = `dlg_${randomUUID()}`;
    const { app, authority } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    // The person's own call, made under a delegation (as a host session acting through an agent run would be): allowed,
    // then refused once the delegation is revoked at the authority, with nothing else changed.
    await authority.grant({ subject: 'ada', capability: READ, delegationId: delegation });
    const delegated: PrincipalClaims = { ...person, delegationId: delegation };
    await invoke(app, READ, connection.id, fixture.read.input, delegated);
    await authority.revokeDelegation(delegation);
    const before = fixture.requests();
    await assert.rejects(invoke(app, READ, connection.id, fixture.read.input, delegated), refusedBy(['DENIED']));
    assert.equal(fixture.requests(), before);
  });

  test(`[${fixture.label}] I7 correlation and provenance: a call made under a run id is found by that id in the effect evidence, attributed to its caller, with no credential in it`, async () => {
    const { app } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    const runId = `run_${randomUUID()}`;
    await invoke(app, READ, connection.id, fixture.read.input, { ...person, runId });
    const found = await app.evidence.findByRunId(runId);
    assert.ok(found.records.length >= 1, 'the call is in the evidence under its run id');
    const record = found.records.find((r) => JSON.stringify(r).includes(READ));
    assert.ok(record, `a record for ${READ}`);
    assert.equal(record.state, 'completed');
    assert.ok(JSON.stringify(record).includes('ada'), 'attributed to the caller');
    assert.ok(!/ya29\.|Bearer |refresh_token|access_token/i.test(JSON.stringify(found)), 'no credential in evidence');
  });

  test(`[${fixture.label}] I8 idempotency: the same consequential call with the same key has one effect at the provider and the same answer`, async () => {
    const { app } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    const reference = `ref-${randomUUID().slice(0, 8)}`;
    const before = fixture.effects(fixture.write.method, fixture.write.path);
    const first = await invoke(app, WRITE, connection.id, fixture.write.input(reference), person, reference);
    const second = await invoke(app, WRITE, connection.id, fixture.write.input(reference), person, reference);
    assert.deepEqual(second, first);
    assert.equal(fixture.effects(fixture.write.method, fixture.write.path) - before, 1, 'one effect');
  });

  test(`[${fixture.label}] I9 no success on acceptance: a failed effect and a lost answer are recorded as failed and unknown, never succeeded`, async () => {
    const { app } = await fixture.services(everything());
    const connection = await fixture.connect(app, person);
    fixture.failNext('failed', fixture.write.method, fixture.write.path);
    const failedKey = `f-${randomUUID().slice(0, 8)}`;
    await assert.rejects(invoke(app, WRITE, connection.id, fixture.write.input(failedKey), person, failedKey));
    fixture.failNext('lost', fixture.write.method, fixture.write.path);
    const lostKey = `l-${randomUUID().slice(0, 8)}`;
    await assert.rejects(invoke(app, WRITE, connection.id, fixture.write.input(lostKey), person, lostKey));
    const calls = await app.invoke('integrations.calls.read', { connectionId: connection.id }, { principal: who(app, person) }) as { capability: string; outcome?: string; idempotencyKey?: string }[];
    const writes = calls.filter((c) => c.capability === WRITE);
    const outcomes = writes.map((c) => c.outcome);
    assert.ok(outcomes.includes('failed'), `a failed outcome is recorded (${JSON.stringify(outcomes)})`);
    assert.ok(!outcomes.includes('succeeded'), `neither is recorded as succeeded (${JSON.stringify(outcomes)})`);
    assert.ok(outcomes.includes('unknown'), `the lost answer (the provider acted, its answer was lost) is recorded unknown (${JSON.stringify(outcomes)})`);
  });

  if (fixture.inbound) {
    const inbound = fixture.inbound;
    test(`[${fixture.label}] I10 inbound events: a verified delivery is accepted once; a replay and a forged delivery are refused`, async () => {
      const { app } = await fixture.services(everything());
      const connection = await fixture.connect(app, person);
      const channel = await inbound.register(app, person, connection);
      const accepted = await channel.deliver() as { accepted: boolean };
      assert.equal(accepted.accepted, true);
      await assert.rejects(channel.replay(), refusedBy(['DENIED']));
      await assert.rejects(channel.forged(), refusedBy(['DENIED']));
    });
  }
}
