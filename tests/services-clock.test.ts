import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createServices } from '../src/_internal.js';
import { TestAuthority } from './support/authority.js';

test('createServices({ now }): a failed job is retried on the host clock, not the system clock', async () => {
  let clock = Date.UTC(2026, 0, 1);
  const services = createServices({
    mode: 'local',
    namespace: 'services-clock-' + Math.random().toString(16).slice(2),
    path: await mkdtemp(join(tmpdir(), 'services-clock-')),
    authorizer: new TestAuthority({ allowAll: true }),
    now: () => new Date(clock),
  });
  const tenantId = 'tenant-clock';
  const caller = services.identify({ principalId: 'user-1', principalType: 'user', tenantId })!;
  let runs = 0;
  services.jobs.register('clock.job', async () => {
    runs += 1;
    if (runs === 1) throw new Error('transient');
  });
  const job = await services.jobs.enqueue({ type: 'clock.job', payload: {} }, caller);
  assert.equal(job.runAt, new Date(clock).toISOString(), 'enqueued at the host time');

  await services.jobs.executeJob(tenantId, job.id, 'worker');
  const failed = (await services.jobs.listJobs(tenantId)).find((j) => j.id === job.id)!;
  assert.equal(failed.status, 'retrying');
  assert.ok(Date.parse(failed.nextAttemptAt!) > clock, 'the retry is scheduled after the host time');
  assert.ok(Date.parse(failed.nextAttemptAt!) < clock + 24 * 3_600_000, 'and on the host clock, not the system clock');
  assert.deepEqual(await services.jobs.listDueJobs(tenantId), [], 'not due before its retry time');

  clock = Date.parse(failed.nextAttemptAt!);
  assert.deepEqual((await services.jobs.listDueJobs(tenantId)).map((j) => j.id), [job.id], 'due once the host clock reaches it');
  await services.jobs.executeJob(tenantId, job.id, 'worker');
  assert.equal(runs, 2);
  assert.equal((await services.jobs.listJobs(tenantId)).find((j) => j.id === job.id)!.status, 'completed');
});

test('createServices({ now }): a job queued inside transaction() is stamped and run on the host clock', async () => {
  let clock = Date.UTC(2026, 0, 1);
  const services = createServices({
    mode: 'local',
    namespace: 'services-clock-tx-' + Math.random().toString(16).slice(2),
    path: await mkdtemp(join(tmpdir(), 'services-clock-tx-')),
    authorizer: new TestAuthority({ allowAll: true }),
    now: () => new Date(clock),
  });
  const tenantId = 'tenant-clock';
  const caller = services.identify({ principalId: 'user-1', principalType: 'user', tenantId })!;
  let runs = 0;
  services.jobs.register('clock.tx', async () => { runs += 1; });
  const context = await services.authorize('jobs.create', caller, { type: 'job', attributes: { jobType: 'clock.tx' } });
  const id = await services.transaction(async (tx) => tx.queueJob({ tenantId, type: 'clock.tx', payload: {} }, context));
  const queued = (await services.jobs.listJobs(tenantId)).find((j) => j.id === id)!;
  assert.equal(queued.runAt, new Date(clock).toISOString(), 'queued at the host time');
  assert.deepEqual((await services.jobs.listDueJobs(tenantId)).map((j) => j.id), [id], 'due on the host clock');
  clock += 1_000;
  await services.jobs.executeJob(tenantId, id, 'worker');
  assert.equal(runs, 1);
});
