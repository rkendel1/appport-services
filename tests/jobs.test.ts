import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createFeltDbRuntime,
  FeltDbJobStore,
  FeltDbJobScheduleStore,
  FeltDbJobAuditSink,
  JobService,
  ScheduleService,
} from '../src/_internal.js';
import type { Job } from '../src/jobs/models.js';
import { ServiceMigrationError } from '../src/authority/errors.js';
import { principal as verified, testGateway } from './support/authority.js';

const caller = (tenantId: string) => verified({ principalId: 'user-1', principalType: 'api_key', tenantId, credentialId: 'key' });

async function createLocalJobService(now?: () => Date) {
  const path = await mkdtemp(join(tmpdir(), 'appport-jobs-test-'));
  const runtime = createFeltDbRuntime({
    mode: 'local',
    namespace: 'jobs-' + Math.random().toString(16).slice(2),
    path,
  });

  const service = new JobService({
    jobStore: new FeltDbJobStore(runtime.db),
    scheduleStore: new FeltDbJobScheduleStore(runtime.db),
    auditSink: new FeltDbJobAuditSink(runtime.db),
    authority: testGateway(runtime.db),
    now,
  });

  return { service, runtime };
}

const principal = (id = 'user-1') => verified({ principalId: id, principalType: 'api_key', tenantId: 'tenant-a', credentialId: 'key' });

test('enqueue creates pending job', async () => {
  const { service, runtime } = await createLocalJobService();

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: { data: 'test' },
  }, caller('tenant-a'));

  assert.ok(job.id);
  assert.equal(job.tenantId, 'tenant-a');
  assert.equal(job.type, 'test.job');
  assert.equal(job.status, 'pending');
  assert.equal(job.attemptCount, 0);
  assert.equal(job.maxAttempts, 5);

  const fetched = await service.getJob('tenant-a', job.id);
  assert.ok(fetched);
  assert.equal(fetched.status, 'pending');

  await runtime.db.close();
});

test('schedule creates scheduled job', async () => {
  const now = new Date('2026-09-10T12:00:00Z');
  const { service, runtime } = await createLocalJobService(() => now);

  const futureTime = new Date('2026-09-10T14:00:00Z').toISOString();

  const job = await service.schedule({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
    runAt: futureTime,
  }, caller('tenant-a'));

  assert.equal(job.status, 'scheduled');
  assert.equal(job.runAt, futureTime);

  await runtime.db.close();
});

test('tenant isolation prevents cross-tenant access', async () => {
  const { service, runtime } = await createLocalJobService();

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
  }, caller('tenant-a'));

  const fetched = await service.getJob('tenant-b', job.id);
  assert.equal(fetched, null);

  await runtime.db.close();
});

test('list jobs filtered by tenant', async () => {
  const { service, runtime } = await createLocalJobService();

  await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
  }, caller('tenant-a'));

  await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
  }, caller('tenant-a'));

  await service.enqueue({
    tenantId: 'tenant-b',
    type: 'test.job',
    payload: {},
  }, caller('tenant-b'));

  const jobsA = await service.listJobs('tenant-a');
  const jobsB = await service.listJobs('tenant-b');

  assert.equal(jobsA.length, 2);
  assert.equal(jobsB.length, 1);

  await runtime.db.close();
});

test('register and execute handler', async () => {
  const { service, runtime } = await createLocalJobService();

  let executed = false;
  service.register('test.job', async (job) => {
    executed = true;
    const payload = job.payload as { value: number };
    assert.equal(payload.value, 42);
  });

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: { value: 42 },
  }, caller('tenant-a'));

  const result = await service.executeJob('tenant-a', job.id, 'worker-1');
  assert.equal(result, true);
  assert.equal(executed, true);

  const fetched = await service.getJob('tenant-a', job.id);
  assert.equal(fetched?.status, 'completed');
  assert.ok(fetched?.completedAt);

  await runtime.db.close();
});

test('handler failure triggers retry', async () => {
  const { service, runtime } = await createLocalJobService();

  let attempts = 0;
  service.register('test.job', async () => {
    attempts++;
    throw new Error('test error');
  });

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
    maxAttempts: 3,
  }, caller('tenant-a'));

  const result1 = await service.executeJob('tenant-a', job.id, 'worker-1');
  assert.equal(result1, false);
  assert.equal(attempts, 1);

  const fetched = await service.getJob('tenant-a', job.id);
  assert.equal(fetched?.status, 'retrying');
  assert.equal(fetched?.attemptCount, 1);
  assert.equal(fetched?.lastError, 'test error');
  assert.ok(fetched?.nextAttemptAt);

  await runtime.db.close();
});

test('max attempts marks job as failed', async () => {
  const { service, runtime } = await createLocalJobService();

  service.register('test.job', async () => {
    throw new Error('persistent failure');
  });

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
    maxAttempts: 2,
  }, caller('tenant-a'));

  await service.executeJob('tenant-a', job.id, 'worker-1');
  let fetched = await service.getJob('tenant-a', job.id);
  assert.equal(fetched?.status, 'retrying');

  await service.executeJob('tenant-a', job.id, 'worker-1');
  fetched = await service.getJob('tenant-a', job.id);
  assert.equal(fetched?.status, 'failed');
  assert.equal(fetched?.attemptCount, 2);

  await runtime.db.close();
});

test('manual retry resets failed job', async () => {
  const { service, runtime } = await createLocalJobService();

  service.register('test.job', async (job) => {
    if (job.attemptCount === 0) {
      throw new Error('first failure');
    }
  });

  const job = await service.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
    maxAttempts: 2,
  }, caller('tenant-a'));

  await service.executeJob('tenant-a', job.id, 'worker-1');
  let fetched = await service.getJob('tenant-a', job.id);
  assert.equal(fetched?.status, 'retrying');

  const retried = await service.retry('tenant-a', job.id, caller('tenant-a'));
  assert.ok(retried);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.attemptCount, 0);
  assert.equal(retried.lastError, undefined);

  await runtime.db.close();
});

test('schedule recurring creates execution jobs', async () => {
  const now = new Date('2026-09-10T12:00:00Z');
  const { service, runtime } = await createLocalJobService(() => now);

  const schedule = await service.scheduleRecurring({
    tenantId: 'tenant-a',
    type: 'test.recurring',
    payload: { id: 123 },
    interval: '1h',
  }, caller('tenant-a'));

  assert.ok(schedule.id);
  assert.equal(schedule.interval, '1h');
  assert.ok(schedule.nextRunAt);

  // First execution is now + 1h
  const nextRun = new Date(schedule.nextRunAt);
  const expectedNext = new Date(now.getTime() + 60 * 60 * 1000);
  assert.equal(nextRun.getTime(), expectedNext.getTime());

  await runtime.db.close();
});

test('restart preserves jobs and schedules', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-jobs-restart-'));
  const namespace = 'restart-' + Math.random().toString(16).slice(2);

  const firstRuntime = createFeltDbRuntime({ mode: 'local', namespace, path });
  const first = new JobService({
    jobStore: new FeltDbJobStore(firstRuntime.db),
    scheduleStore: new FeltDbJobScheduleStore(firstRuntime.db),
    auditSink: new FeltDbJobAuditSink(firstRuntime.db),
    authority: testGateway(firstRuntime.db),
  });

  const job = await first.enqueue({
    tenantId: 'tenant-a',
    type: 'test.job',
    payload: {},
  }, caller('tenant-a'));

  const schedule = await first.scheduleRecurring({
    tenantId: 'tenant-a',
    type: 'test.recurring',
    payload: {},
    interval: '1h',
  }, caller('tenant-a'));

  await firstRuntime.db.close();
  const runtime = createFeltDbRuntime({ mode: 'local', namespace, path });
  const second = new JobService({
    jobStore: new FeltDbJobStore(runtime.db),
    scheduleStore: new FeltDbJobScheduleStore(runtime.db),
    auditSink: new FeltDbJobAuditSink(runtime.db),
    authority: testGateway(runtime.db),
  });

  const fetchedJob = await second.getJob('tenant-a', job.id);
  assert.equal(fetchedJob?.principal?.principalId, 'user-1');
  const fetchedSchedule = await second.getSchedule('tenant-a', schedule.id);

  assert.ok(fetchedJob);
  assert.equal(fetchedJob.status, 'pending');
  assert.ok(fetchedSchedule);
  assert.equal(fetchedSchedule.enabled, true);

  await runtime.db.close();
});

test('disable schedule stops generating jobs', async () => {
  const { service, runtime } = await createLocalJobService();

  const schedule = await service.scheduleRecurring({
    tenantId: 'tenant-a',
    type: 'test.recurring',
    payload: {},
    interval: '1h',
  }, caller('tenant-a'));

  const disabled = await service.disableSchedule('tenant-a', schedule.id, caller('tenant-a'));
  assert.ok(disabled);
  assert.equal(disabled.enabled, false);

  const fetched = await service.getSchedule('tenant-a', schedule.id);
  assert.equal(fetched?.enabled, false);

  await runtime.db.close();
});

test('schedules service exposes recurring schedules as a first-class authorized surface', async () => {
  const { service: jobs, runtime } = await createLocalJobService();
  const schedules = new ScheduleService({ jobs, authority: testGateway(runtime.db) });
  await assert.rejects(schedules.create({
    tenantId: 'tenant-a',
    type: 'test.recurring',
    payload: { ok: true },
    interval: '1h',
    createdBy: 'someone-else',
  }, principal()), ServiceMigrationError);
  const created = await schedules.create({
    tenantId: 'tenant-a',
    type: 'test.recurring',
    payload: { ok: true },
    interval: '1h',
  }, principal());
  assert.equal(created.createdBy, 'user-1');
  assert.equal((await schedules.list('tenant-a', principal())).length, 1);
  assert.equal((await schedules.disable('tenant-a', created.id, principal()))?.enabled, false);
  await runtime.db.close();
});

test('the same key with another Date in the payload is a conflict, and with the same Date the same job', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-jobs-test-'));
  const runtime = createFeltDbRuntime({ mode: 'local', namespace: 'jobs-dates', path });
  // FeltDB refuses a Date itself. This is a store that keeps a job as JSON, as most would.
  const feltdb = new FeltDbJobStore(runtime.db);
  const jobStore = Object.assign(Object.create(feltdb) as FeltDbJobStore, { create: (job: Job) => feltdb.create(JSON.parse(JSON.stringify(job)) as Job) });
  const service = new JobService({ jobStore, scheduleStore: new FeltDbJobScheduleStore(runtime.db), auditSink: new FeltDbJobAuditSink(runtime.db), authority: testGateway(runtime.db) });
  try {
    const enqueue = (at: unknown) => service.enqueue({ tenantId: 'tenant-a', type: 'reminder', payload: { at }, idempotencyKey: 'reminder-1' }, principal());
    const first = await enqueue(new Date(0));
    assert.equal((await enqueue(new Date(0))).id, first.id);
    assert.equal((await enqueue('1970-01-01T00:00:00.000Z')).id, first.id, 'a Date is stored as this text, so the text is the same payload');
    await assert.rejects(enqueue(new Date(1e12)), { code: 'CONFLICT' });
  } finally {
    await runtime.db.close();
  }
});
