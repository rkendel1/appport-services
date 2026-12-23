import { PropertyType } from '@activepieces/pieces-framework';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appport } from '../src/index';
import { appportAuth } from '../src/lib/auth';
import { Answer, MANIFEST, startApplication } from './support/application';

type Application = Awaited<ReturnType<typeof startApplication>>;
let running: Application | undefined;

async function start(options: Parameters<typeof startApplication>[0] = {}): Promise<Application> {
  running = await startApplication(options);
  return running;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.close();
  running = undefined;
});

function run({ application, action, props }: { application: Application; action: string; props: Record<string, unknown> }): Promise<any> {
  const found: any = appport.actions()[action];
  return found.run({ auth: application.auth, propsValue: { onFailure: 'stop', ...props }, run: { id: 'run-1' }, step: { name: 'step_1' } });
}

const succeed: Answer = () => ({ status: 200, response: { ok: true, output: { held: true }, authorizationDecision: { decisionId: 'dec_1' } } });
const refuse = (error: Record<string, unknown>, status = 403): Answer => () => ({ status, response: { ok: false, error } });

describe('connection', () => {
  const validate = (auth: Record<string, unknown>) => (appportAuth as any).validate({ auth, server: {} });

  it('accepts an AppPort application and sends the token only as a bearer token', async () => {
    const application = await start();
    expect(await validate(application.auth.props)).toEqual({ valid: true });
    expect(application.requests.map((request) => [request.path, request.authorization])).toEqual([
      ['/.well-known/appport', 'Bearer token-1'],
      ['/appport/manifest', 'Bearer token-1'],
    ]);
  });

  it('explains why something is not an AppPort application', async () => {
    const application = await start({ discovery: { protocol: 'other/1' } });
    expect(await validate(application.auth.props)).toMatchObject({ valid: false, error: expect.stringContaining('is not an AppPort application') });
    expect(await validate({ baseUrl: 'orders.example.com' })).toMatchObject({ valid: false, error: expect.stringContaining("must start with 'https://'") });
  });

  it('never sends the token to another origin the application names', async () => {
    const other = await startApplication();
    const application = await start({ discovery: { manifest: `${other.baseUrl}/appport/manifest` } });
    expect(await validate(application.auth.props)).toMatchObject({ valid: false, error: expect.stringContaining('only sent to the Application URL') });
    expect(other.requests).toEqual([]);
    await other.close();
  });
});

describe('choosing a capability', () => {
  const options = async (application: Application, action: string) => {
    const found: any = appport.actions()[action];
    return found.props.capability.options({ auth: application.auth }, {});
  };
  const fields = async (application: Application, capability: string) => {
    const found: any = appport.actions()['invoke_capability'];
    return found.props.input.props({ auth: application.auth, capability }, {});
  };

  it('lists what the application publishes, with what each one does', async () => {
    const application = await start();
    expect((await options(application, 'invoke_capability')).options.map((option: any) => [option.value, option.label])).toEqual([
      ['orders.get@1', 'orders.get — Look up an order (read-only)'],
      ['orders.hold@1', 'orders.hold — Put an order on hold'],
      ['gate.open@1', 'gate.open — Open the gate (needs approval)'],
      ['orders.archive@1', 'orders.archive — Archive an order'],
      ['orders.find@1', 'orders.find v1 (read-only, deprecated)'],
      ['orders.find@2', 'orders.find v2 (read-only)'],
    ]);
  });

  it('offers only declared observations for reading: an unstated effect is not one', async () => {
    const application = await start();
    expect((await options(application, 'read_capability')).options.map((option: any) => option.value)).toEqual(['orders.get@1', 'orders.find@1', 'orders.find@2']);
  });

  it('shows the fields of the chosen capability and what using it means', async () => {
    const application = await start();
    const props = await fields(application, 'gate.open@1');
    expect(props['angle']).toMatchObject({ type: PropertyType.NUMBER, description: '(maximum 90, whole number)' });
    expect(props['/about']).toMatchObject({ type: PropertyType.MARKDOWN });
    expect(props['/about'].description ?? props['/about'].value).toMatch(/The gate moves\..*gate\.actuate.*Needs approval\*\* by shift lead.*Nobody is in the lane/s);
    expect((await fields(application, 'orders.archive@1'))['/about'].description ?? '').toContain('does not say whether this changes anything');
  });
});

describe('using a capability', () => {
  it('sends a typed appport/1 request and returns the output with where it came from', async () => {
    const application = await start({ answer: succeed });
    const result = await run({ application, action: 'invoke_capability', props: { capability: 'orders.hold@1', input: { orderId: 'ord_1' }, idempotencyKey: 'evt_1-hold', approvalReference: 'apr_1' } });
    expect(application.calls()).toEqual([
      {
        protocol: 'appport/1',
        type: 'request',
        requestId: expect.stringMatching(/^req_/),
        capability: { name: 'orders.hold', version: 1 },
        input: { orderId: 'ord_1' },
        idempotencyKey: 'evt_1-hold',
        timeoutMs: 5000,
        traceId: 'run-1',
        invocation: { approvalRef: 'apr_1' },
      },
    ]);
    expect(result).toEqual({
      outcome: 'succeeded',
      output: { held: true },
      error: null,
      application: 'com.example.orders',
      capability: 'orders.hold@1',
      requestId: application.calls()[0]['requestId'],
      authorizationDecision: { decisionId: 'dec_1' },
    });
  });

  it('stops with the reason when the application refuses, and says nothing changed', async () => {
    const application = await start({ answer: refuse({ code: 'FORBIDDEN', message: 'Missing permission orders.write' }) });
    await expect(run({ application, action: 'invoke_capability', props: { capability: 'orders.hold@1', input: { orderId: 'ord_1' } } })).rejects.toThrow(
      /refused orders\.hold@1, and nothing was changed\. FORBIDDEN: Missing permission orders\.write \[request req_/
    );
    expect(application.calls()).toHaveLength(1);
  });

  it('can continue with the outcome instead', async () => {
    const application = await start({ answer: refuse({ code: 'FORBIDDEN', message: 'No', details: { reason: 'APPROVAL_REQUIRED' } }) });
    expect(await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {}, onFailure: 'continue' } })).toMatchObject({
      outcome: 'rejected',
      output: null,
      error: { code: 'FORBIDDEN', details: { reason: 'APPROVAL_REQUIRED' } },
    });
  });

  it('sends a new key with every run when none is given, so a capability that demands one can be used', async () => {
    const application = await start({ answer: succeed });
    const hold = () => run({ application, action: 'invoke_capability', props: { capability: 'orders.hold@1', input: { orderId: 'ord_1' } } });
    await hold();
    await hold();
    await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {} } });
    const [first, second, gate] = application.calls();
    expect(first['idempotencyKey']).toBe(first['requestId']);
    expect(second['idempotencyKey']).toBe(second['requestId']);
    expect(first['idempotencyKey']).not.toBe(second['idempotencyKey']);
    expect(gate).not.toHaveProperty('idempotencyKey');
  });

  it('refuses a key the capability would ignore, before anything runs', async () => {
    const application = await start({ answer: succeed });
    await expect(run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {}, idempotencyKey: 'k' } })).rejects.toThrow('does not accept an idempotency key');
    expect(application.calls()).toEqual([]);
  });

  it('does not run protocol plumbing, streams or unpublished capabilities', async () => {
    const application = await start({ answer: succeed });
    for (const capability of ['appport.events.read@1', 'orders.tail@1', 'orders.gone@1']) {
      await expect(run({ application, action: 'invoke_capability', props: { capability, input: {} } })).rejects.toThrow('does not publish a capability');
    }
    expect(application.calls()).toEqual([]);
  });
});

describe('when it is not known what happened', () => {
  const lost: Answer = (body) => (body['capability'] as { name: string }).name === 'gate.open' ? 'drop' : { status: 200, response: { ok: true, output: { status: 'unrecorded' } } };

  it('never sends the call twice, asks the application once, and says it is unknown', async () => {
    const application = await start({ answer: lost });
    await expect(run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: { angle: 90 } } })).rejects.toThrow(/not known whether gate\.open@1 took effect\. Do not repeat it before checking\. NO_ANSWER/);
    const [call, question] = application.calls();
    expect(application.calls()).toHaveLength(2);
    expect(question).toMatchObject({ capability: { name: 'appport.invocation.status', version: 1 }, input: { requestId: call['requestId'] } });
  });

  it('settles the outcome when the application knows it', async () => {
    let asked = 0;
    const application = await start({
      answer: (body) => {
        if ((body['capability'] as { name: string }).name === 'gate.open') return refuse({ code: 'CONFLICT', message: 'unknown', details: { reason: 'EFFECT_OUTCOME_UNKNOWN', callId: 'call_9' } }, 409)(body);
        asked += 1;
        return { status: 200, response: { ok: true, output: asked === 1 ? { status: 'in_progress' } : { status: 'succeeded', output: { angle: 90 } } } };
      },
    });
    expect(await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: { angle: 90 } } })).toMatchObject({ outcome: 'succeeded', output: { angle: 90 }, requestId: 'call_9' });
    expect(application.calls()[1]).toMatchObject({ input: { requestId: 'call_9' } });
  });

  it('treats a gateway page, a timeout and an unnamed code as unknown', async () => {
    for (const answer of [
      () => ({ status: 502, raw: '<html>Bad gateway</html>' }),
      refuse({ code: 'TIMEOUT', message: 'Deadline exceeded' }, 504),
      refuse({ code: 'WAT', message: '?' }, 500),
    ] satisfies Answer[]) {
      const application = await startApplication({ manifest: { ...MANIFEST, capabilities: MANIFEST.capabilities.filter((item) => item.name !== 'appport.invocation.status') }, answer });
      expect(await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {}, onFailure: 'continue' } })).toMatchObject({ outcome: 'unknown' });
      await application.close();
    }
  });

  it('gives up waiting after the timeout, and that is unknown too', async () => {
    const application = await start({ manifest: { ...MANIFEST, capabilities: MANIFEST.capabilities.filter((item) => item.name !== 'appport.invocation.status') }, answer: () => 'hang' });
    const started = Date.now();
    expect(await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {}, timeoutSeconds: 0.1, onFailure: 'continue' } })).toMatchObject({ outcome: 'unknown', error: { message: 'No answer arrived in time.' } });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 10_000);

  it('knows nothing was sent when the application is down', async () => {
    const application = await startApplication();
    await application.close();
    expect(await run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {}, onFailure: 'continue' } })).toMatchObject({ outcome: 'failed', error: { code: 'NOT_SENT' } });
    await expect(run({ application, action: 'invoke_capability', props: { capability: 'gate.open@1', input: {} } })).rejects.toThrow(/Could not read .*ECONNREFUSED/);
  });
});

describe('reading', () => {
  it('runs an observation', async () => {
    const application = await start({ answer: () => ({ status: 200, response: { ok: true, output: { status: 'open' } } }) });
    expect(await run({ application, action: 'read_capability', props: { capability: 'orders.get@1', input: { orderId: 'ord_1' } } })).toMatchObject({ outcome: 'succeeded', output: { status: 'open' } });
  });

  it('refuses anything the application does not declare as one, whoever filled in the field', async () => {
    const application = await start({ answer: succeed });
    for (const capability of ['orders.hold@1', 'orders.archive@1', 'gate.open']) {
      await expect(run({ application, action: 'read_capability', props: { capability, input: { orderId: 'ord_1' } } })).rejects.toThrow('was not run');
    }
    expect(application.calls()).toEqual([]);
  });
});

describe('finding capabilities and checking outcomes', () => {
  it('describes what is published, with schemas only when asked', async () => {
    const application = await start();
    const found = await run({ application, action: 'describe_application', props: { search: 'gate OPEN' } });
    expect(found).toMatchObject({
      application: { id: 'com.example.orders', name: 'Orders', version: '2.1.0' },
      capabilities: [{ capability: 'gate.open@1', effect: 'consequential', permissions: ['gate.actuate'], needsApproval: true, approver: 'shift lead', effects: ['The gate moves.'] }],
      events: [],
    });
    expect(found.capabilities[0]).not.toHaveProperty('inputSchema');
    const everything = await run({ application, action: 'describe_application', props: { includeSchemas: true } });
    expect(everything.capabilities.find((item: any) => item.capability === 'orders.archive@1')).toMatchObject({ effect: 'unstated', inputSchema: { required: ['orderId'] } });
    expect(everything.events).toMatchObject([{ event: 'orders.held', payloadSchema: { required: ['orderId'] } }]);
  });

  it('asks what happened to an earlier call', async () => {
    const application = await start({ answer: () => ({ status: 200, response: { ok: true, output: { status: 'unknown' } } }) });
    expect(await run({ application, action: 'check_outcome', props: { requestId: 'req_1' } })).toEqual({ status: 'unknown' });
    expect(application.calls()[0]).toMatchObject({ capability: { name: 'appport.invocation.status' }, input: { requestId: 'req_1' } });
  });
});

describe('credentials', () => {
  it('stay out of errors and logs', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts) => { logged.push(parts.map((part) => (part instanceof Error ? `${part.message}${JSON.stringify(part)}` : String(part))).join(' ')); });
    const application = await start({ answer: refuse({ code: 'FORBIDDEN', message: 'No' }) });
    const error = await run({ application, action: 'invoke_capability', props: { capability: 'orders.hold@1', input: { orderId: 'secret-order' } } }).catch((caught: Error) => caught);
    expect(`${error.message}${logged.join()}`).not.toMatch(/token-1|secret-order/);
  });
});
