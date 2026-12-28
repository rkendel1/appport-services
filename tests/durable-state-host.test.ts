/**
 * Durable state through AppPort Services: an application asks for `org.appport.durable-state` and never learns that
 * @appport/feltdb (providers/feltdb) answers, embedded or on a FeltDB server. The host's registration is the only place
 * that says so. FELTDB_SERVER_BIN runs the server's part, which needs @feltdb/core 0.29; without it that part is reported as skipped.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defineProvider, providerCapability, PROVIDER_CONTRACT_V2 } from '@appport/core';
import { s } from '@appport/schema';

import { createServices, isServiceAuthorityError, type IntegrationProviderRegistration, type PrincipalClaims, type ProviderDescriptor } from '../src/index.js';
import { feltdb } from '../providers/feltdb/src/index.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const CONTRACT = 'org.appport.durable-state';
const HOST = 'service:shop';
const KEY = 'credential-ref:shop-state' as const;
const ada: PrincipalClaims = { principalId: 'ada', principalType: 'host_session', tenantId: 'acme' };
const auditor: PrincipalClaims = { principalId: 'vic', principalType: 'host_session', tenantId: 'acme' };
const elsewhere: PrincipalClaims = { principalId: 'ada', principalType: 'host_session', tenantId: 'globex' };

const scratch = mkdtempSync(join(tmpdir(), 'durable-state-'));
const servers = new Set<ChildProcess>();
after(() => { for (const server of servers) server.kill('SIGKILL'); rmSync(scratch, { recursive: true, force: true }); });

async function host(registration: Omit<IntegrationProviderRegistration, 'definition' | 'tenantId'>, key?: string) {
  const authority = new TestAuthority();
  await authority.grant({ subject: HOST, capability: 'integrations.providers.start' });
  for (const subject of ['ada', 'vic']) for (const capability of ['state.read', 'state.query', 'integrations.providers.read']) await authority.grant({ subject, capability });
  await authority.grant({ subject: 'ada', capability: 'state.commit' });
  const custody = new MemoryCustody();
  if (key) await custody.store({ reference: { secretId: 'shop-state', tenantId: 'acme' }, value: key, context: { tenantId: 'acme', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  const log: string[] = [];
  const say = (line: string) => void log.push(line);
  const services = createServices({
    memory: true, namespace: `shop-${crypto.randomUUID()}`, application: 'shop', authorizer: authority, credentials: custody, servicePrincipal: { principalId: HOST },
    integrations: { log: { info: say, warn: say, error: say }, providers: [{ definition: feltdb, tenantId: 'acme', ...registration }] },
  });
  const call = <T = any>(who: PrincipalClaims, capability: string, input: unknown, idempotencyKey?: string) =>
    services.invoke(capability as never, { input, ...(idempotencyKey ? { idempotencyKey } : {}) } as never, { principal: services.identify(who)! }) as Promise<T>;
  return { services, log, call, close: () => services.integrations!.close() };
}

/** examples/durable-state as someone runs it who installed the packages: in a folder of its own, by their names. */
function example(name: string) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const directory = join(scratch, name);
  cpSync(join(root, 'examples/durable-state'), directory, { recursive: true });
  for (const [dependency, built] of [['@appport/services', 'src/index.js'], ['@appport/feltdb', 'providers/feltdb/src/index.js']] as const) {
    mkdirSync(join(directory, 'node_modules', dependency), { recursive: true });
    writeFileSync(join(directory, 'node_modules', dependency, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
    const from = JSON.stringify(pathToFileURL(join(root, 'dist', built)).href);
    writeFileSync(join(directory, 'node_modules', dependency, 'index.js'), `export * from ${from};\n${dependency === '@appport/feltdb' ? `export { default } from ${from};\n` : ''}`);
  }
  symlinkSync(join(root, 'node_modules/@feltdb'), join(directory, 'node_modules/@feltdb'));
  return (env: Record<string, string> = {}) => {
    const run = spawnSync(process.execPath, ['host.mjs'], { cwd: directory, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30_000 });
    return `${run.stdout}${run.stderr}`;
  };
}

/** The application: written to the contract, with no provider's name in it. */
async function application(shop: Awaited<ReturnType<typeof host>>) {
  const providers = await shop.services.invoke('integrations.providers.read' as never, {} as never, { principal: shop.services.identify(ada)! }) as ProviderDescriptor[];
  const operations = providers.flatMap((provider) => provider.capabilities).filter((capability) => capability.fulfills?.some((claim) => claim.contract === CONTRACT && claim.version === 1)).map((capability) => capability.name).sort();
  assert.deepEqual(operations, ['state.commit', 'state.query', 'state.read']);

  const read = (who = ada) => shop.call(who, 'state.read', { collection: 'orders', id: 'o-1' }).then((answer) => answer.record);
  const create = { writes: [{ collection: 'orders', id: 'o-1', value: { customer: 'ada', total: 40.25 }, when: { absent: true } }] };
  const made = await shop.call(ada, 'state.commit', create, 'create-o-1');
  assert.deepEqual(await shop.call(ada, 'state.commit', create, 'create-o-1'), made, 'the same request again is answered, not made again');
  const seen = await read();
  assert.deepEqual(seen, { id: 'o-1', version: made.versions[0].version, value: { customer: 'ada', total: 40.25 } });

  const ship = (key: string) => shop.call(ada, 'state.commit', { writes: [{ collection: 'orders', id: 'o-1', value: { ...seen.value, shipped: key }, when: { version: seen.version } }] }, key);
  const race = await Promise.allSettled([ship('a'), ship('b')]);
  assert.equal(race.filter((attempt) => attempt.status === 'fulfilled').length, 1, 'of two writers holding one version, one wins');
  await assert.rejects(shop.call(auditor, 'state.commit', create, 'x'), (error: unknown) => isServiceAuthorityError(error) && error.code === 'DENIED');
  assert.deepEqual(await read(auditor), await read(), 'who may only read, reads the same');
  return read();
}

/** @appport/feltdb answers the contract's versions with @feltdb/core 0.29; until that is published, this part is reported as skipped. */
const feltdbCore = (JSON.parse(readFileSync(fileURLToPath(new URL('../../node_modules/@feltdb/core/package.json', import.meta.url)), 'utf8')) as { version: string }).version;
const feltdbCoreMinor = Number(feltdbCore.split('.')[1]);
const needsCore029 = feltdbCoreMinor >= 29 ? false : `@feltdb/core ${feltdbCore} is installed; @appport/feltdb needs 0.29`;

test('embedded: found by its contract, written, read, and there after a restart', { skip: needsCore029 }, async () => {
  const config = { path: join(scratch, 'embedded') };
  const first = await host({ config });
  const saved = await application(first);
  await first.close();
  const second = await host({ config });
  assert.deepEqual((await second.call(ada, 'state.read', { collection: 'orders', id: 'o-1' })).record, saved);
  await second.close();
});

test('the example saves, and a new process counts on', () => {
  const run = example('example');
  assert.match(run(), /^home was visited 1 times, says \.\/state$/m);
  assert.match(run(), /^home was visited 2 times, says \.\/state$/m);
});

test('one tenant\'s records and keys are not another\'s, though both call the same provider', async () => {
  const shop = await host({ config: { path: join(scratch, 'tenants') } });
  const write = (who: PrincipalClaims, total: number) => shop.call(who, 'state.commit', { writes: [{ collection: 'orders', id: 'o-1', value: { total }, when: { absent: true } }] }, 'same-key');
  await write(ada, 1);
  assert.equal((await shop.call(elsewhere, 'state.read', { collection: 'orders', id: 'o-1' })).record, null);
  await write(elsewhere, 2);
  assert.deepEqual((await shop.call(elsewhere, 'state.query', { collection: 'orders', limit: 10 })).records.map((record: any) => record.value.total), [2]);
  assert.equal((await shop.call(ada, 'state.read', { collection: 'orders', id: 'o-1' })).record.value.total, 1);
  await shop.close();
});

test('two providers of one contract are refused: the host says which one the application uses', () => {
  const other = defineProvider({
    id: 'otherstore', version: '1.0.0', contract: PROVIDER_CONTRACT_V2, configuration: s.object({}),
    capabilities: feltdb.capabilities.map((capability) => providerCapability({ ...capability.options, handler: async () => { throw new Error('not called'); } } as never)),
    start: async () => ({ runtime: {} }),
  } as never);
  const install = (...definitions: any[]) => createServices({ memory: true, application: 'shop', authorizer: new TestAuthority(), integrations: { providers: definitions.map((definition) => ({ definition, tenantId: 'acme', config: { path: scratch } })) } });
  assert.throws(() => install(feltdb, other), /"state\.commit" is already declared, by provider:feltdb: install one provider of it|"state\.\w+" is already declared, by provider:feltdb/);
  assert.doesNotThrow(() => install(other));
});

const binary = process.env.FELTDB_SERVER_BIN;
test('a FeltDB server: the same application, its key from custody; a wrong key and a stopped server say so', { skip: binary ? false : 'FELTDB_SERVER_BIN is not set' }, async () => {
  const dir = join(scratch, 'server');
  const port = await new Promise<number>((resolve) => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const env = { ...process.env, FELTDB_MASTER_KEY: 'durable-state-host-test' };
  const url = `http://127.0.0.1:${port}`;
  spawnSync('mkdir', ['-p', dir]);
  const made = spawnSync(binary!, ['keys', 'create', '--keys', join(dir, 'keys.json'), '--name', 'operator', '--scope', '*', '--namespace', '*', '--secret-file', join(dir, 'operator')], { env, encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const start = async () => {
    const server = spawn(binary!, ['--host', '127.0.0.1', '--port', String(port), '--auth', '--data', join(dir, 'feltdb.log'), '--keys', join(dir, 'keys.json')], { env, stdio: 'ignore' });
    servers.add(server);
    for (let i = 0; i < 300 && !(await fetch(`${url}/ready`).then((answer) => answer.ok, () => false)); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    return server;
  };
  const stop = (server: ChildProcess) => new Promise((resolve) => { server.once('exit', resolve); server.kill('SIGKILL'); });
  let server = await start();
  const provisioned = await (await fetch(`${url}/api/provision`, { method: 'POST', headers: { authorization: `Bearer ${readFileSync(join(dir, 'operator'), 'utf8').trim()}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shop' }) })).json() as { key: { secret: string } };

  const registration = { config: { url }, credentials: { key: KEY } };
  const shop = await host(registration, provisioned.key.secret);
  await shop.services.integrations!.startProviders();
  const saved = await application(shop);
  assert.deepEqual(await shop.services.integrations!.health(), { feltdb: { state: 'ready' } });

  await stop(server);
  await assert.rejects(shop.call(ada, 'state.read', { collection: 'orders', id: 'o-1' }));
  assert.equal((await shop.services.integrations!.health()).feltdb!.state, 'failed');
  server = await start();
  assert.deepEqual((await shop.call(ada, 'state.read', { collection: 'orders', id: 'o-1' })).record, saved, 'the same host reads again, without a restart');
  await shop.close();

  const wrong = await host(registration, 'not-a-key-of-this-server');
  await assert.rejects(wrong.services.integrations!.startProviders(), (error: unknown) => isServiceAuthorityError(error) && error.details.reason === 'provider_start_failed');
  assert.match(wrong.log.join('\n'), /refused the credential "key" \(AUTHENTICATION_REQUIRED\)\. Make a key with: feltdb provision/);
  assert.ok(!wrong.log.join('\n').includes('not-a-key-of-this-server'));
  await wrong.close();

  const run = example('example-server');
  assert.match(run({ FELTDB_URL: url, FELTDB_TOKEN: provisioned.key.secret }), /^home was visited 1 times, says http:/m);
  assert.match(run({ FELTDB_URL: url, FELTDB_TOKEN: provisioned.key.secret }), /^home was visited 2 times, says http:/m);
  assert.match(run({ FELTDB_URL: url, FELTDB_TOKEN: 'wrong' }), /refused the credential "key"/);
  const silent = createServices({ memory: true, application: 'shop', authorizer: new TestAuthority({ allowAll: true }), servicePrincipal: { principalId: HOST }, integrations: { providers: [{ definition: feltdb, tenantId: 'acme', config: { url } }] } });
  await assert.rejects(silent.integrations!.startProviders(), /could not start\. To see why, give createServices a log/);
  await silent.integrations!.close();
  await stop(server);

  const early = await host(registration, provisioned.key.secret);
  await early.services.integrations!.startProviders();
  assert.match(early.log.join('\n'), /does not answer yet \(SERVICE_UNAVAILABLE\)/);
  server = await start();
  assert.deepEqual((await early.call(ada, 'state.read', { collection: 'orders', id: 'o-1' })).record, saved, 'a host that started before the server works once it is there');
  await early.close();
  await stop(server);
});
