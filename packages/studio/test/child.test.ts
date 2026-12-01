import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChildLine, JsonObject, RunValue, StudioRequest } from '../src/protocol.js';
import { removeFolder } from './harness.js';

const childPath = fileURLToPath(new URL('../src/child/child.ts', import.meta.url));
const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const editable = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
const readonlyFixture = fileURLToPath(new URL('./fixtures/readonly.studio.ts', import.meta.url));
const readonlyCasesFixture = fileURLToPath(
  new URL('./fixtures/cases-readonly.studio.ts', import.meta.url),
);
const orderedFixture = fileURLToPath(new URL('./fixtures/ordered.studio.ts', import.meta.url));
const invalidFixture = fileURLToPath(new URL('./fixtures/invalid.studio.ts', import.meta.url));

let dir: string;
let store: string;
const initial = { config: { prompt: 'saved' }, cases: [{ id: 'a', input: 'one' }] };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trialkit-studio-child-'));
  store = join(dir, 'store.json');
  await writeFile(store, JSON.stringify(initial));
});
afterEach(async () => {
  await removeFolder(dir);
});

interface ChildOutput {
  code: number | null;
  lines: ChildLine[];
  stderr: string;
}

function start(request: StudioRequest | string, fixture = editable) {
  const process = spawn(globalThis.process.execPath, ['--import', loader, childPath, fixture], {
    env: { ...globalThis.process.env, TRIALKIT_STUDIO_TEST_STORE: store },
    stdio: 'pipe',
  });
  const completion = Promise.withResolvers<ChildOutput>();
  const ready = Promise.withResolvers<void>();
  let stdout = '';
  let stderr = '';
  process.stdout.setEncoding('utf8');
  process.stderr.setEncoding('utf8');
  process.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  process.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    if (stderr.includes('TASK_READY')) ready.resolve();
  });
  process.once('error', completion.reject);
  process.once('close', (code) => {
    try {
      const lines = stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as ChildLine);
      completion.resolve({ code, lines, stderr });
    } catch (error) {
      completion.reject(
        new Error(`child exited ${code}; stdout: ${stdout}; stderr: ${stderr}`, { cause: error }),
      );
    }
  });
  process.stdin.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`);
  return { process, completion: completion.promise, ready: ready.promise };
}

function runRequest(
  config: JsonObject = { prompt: 'draft' },
): Extract<StudioRequest, { action: 'run' }> {
  return {
    protocol: 1,
    action: 'run',
    config,
    cases: initial.cases,
    trials: 1,
    dir: join(dir, 'runs'),
    tempDir: dir,
  };
}

function completedRun(output: ChildOutput): RunValue {
  const last = output.lines.at(-1);
  if (!(last?.type === 'result' && last.ok && 'file' in last.value)) {
    throw new Error(`expected a run result: ${JSON.stringify(output)}`);
  }
  return last.value;
}

async function stored(): Promise<{ calls?: unknown }> {
  return JSON.parse(await readFile(store, 'utf8')) as { calls?: unknown };
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addSchema(
  JSON.parse(
    await readFile(new URL('../../../spec/schemas/events.schema.json', import.meta.url), 'utf8'),
  ) as object,
);
const validateLine = ajv.compile(
  JSON.parse(
    await readFile(
      new URL('../../../spec/schemas/studio-protocol.schema.json', import.meta.url),
      'utf8',
    ),
  ) as object,
);

describe('studio child protocol', () => {
  it('loads validated editable cases and the definition policy', async () => {
    await writeFile(
      store,
      JSON.stringify({
        config: { prompt: 'saved', required: 2, earlyStop: false, retries: 3 },
        cases: [{ id: 'a', input: 'one', expected: null, tags: ['tag'] }],
      }),
    );
    const output = await start({ protocol: 1, action: 'load' }).completion;
    expect(output.code).toBe(0);
    expect(output.lines).toEqual([
      {
        type: 'result',
        ok: true,
        value: {
          evalName: 'fixture eval',
          config: { prompt: 'saved', required: 2, earlyStop: false, retries: 3 },
          labels: { model: 'fake', studio: 'true' },
          cases: [{ id: 'a', input: 'one', tags: ['tag'] }],
          casesEditable: true,
          policy: { trials: 2, verdict: { atLeast: 2 }, earlyStop: false, errorRetries: 3 },
          scorers: [{ name: 'fake', version: '1' }],
        },
      },
    ]);
    expect(validateLine(output.lines[0])).toBe(true);
  });

  it('refuses invalid loaded rows through the shared case validator', async () => {
    await writeFile(
      store,
      JSON.stringify({
        ...initial,
        cases: [{ id: 'a', input: 'one', unexpected: true }],
      }),
    );
    const output = await start({ protocol: 1, action: 'load' }).completion;
    expect(output.code).toBe(1);
    expect(output.lines[0]).toMatchObject({
      type: 'result',
      ok: false,
      error: { name: 'TypeError', message: expect.stringContaining('unknown field') },
    });
  });

  it('loads definition cases read-only, redirects import output and exits with an open handle', async () => {
    const output = await start({ protocol: 1, action: 'load' }, readonlyFixture).completion;
    expect(output.code).toBe(0);
    expect(output.stderr).toContain('import console output');
    expect(output.stderr).toContain('import direct output');
    expect(output.lines).toEqual([
      {
        type: 'result',
        ok: true,
        value: {
          evalName: 'read only',
          config: { prompt: 'saved' },
          labels: { studio: 'true' },
          cases: [{ id: 'own', input: 'saved', expected: 'yes', tags: ['fixed'] }],
          casesEditable: false,
          policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
          scorers: [{ name: 'checks', version: '1' }],
        },
      },
    ]);
    expect(validateLine(output.lines[0])).toBe(true);
  });

  it('loads a case source without save as read-only', async () => {
    const output = await start({ protocol: 1, action: 'load' }, readonlyCasesFixture).completion;
    expect(output.code).toBe(0);
    expect(output.lines[0]).toMatchObject({
      type: 'result',
      ok: true,
      value: {
        cases: initial.cases,
        casesEditable: false,
      },
    });
    const attempt = await start(
      {
        protocol: 1,
        action: 'save',
        target: 'cases',
        next: initial.cases,
        loaded: initial.cases,
      },
      readonlyCasesFixture,
    ).completion;
    expect(attempt.code).toBe(1);
    expect(attempt.lines[0]).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'cases.save is not available' },
    });
  });

  it('preserves config key order when loading and passing a draft to eval', async () => {
    const loaded = await start({ protocol: 1, action: 'load' }, orderedFixture).completion;
    const line = loaded.lines[0];
    if (!(line?.type === 'result' && line.ok && 'config' in line.value)) {
      throw new Error(`load failed: ${JSON.stringify(loaded)}`);
    }
    expect(Object.keys(line.value.config)).toEqual(['z', 'a']);
    const output = await start(runRequest({ z: 1, a: 2 }), orderedFixture).completion;
    expect(output.code).toBe(0);
    expect(output.lines).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          type: 'AttachmentAdded',
          name: 'run',
          value: { input: 'one', output: 'z,a' },
        }),
      }),
    );
  });

  it('streams events then one result, and writes the same events with draft config to JSONL', async () => {
    const config = { prompt: 'draft\u2028and\u2029more', mode: 'stdout' };
    const output = await start(runRequest(config)).completion;
    expect(output.code).toBe(0);
    expect(output.stderr).toContain('direct stdout');
    expect(output.stderr).toContain('console stdout');
    const result = completedRun(output);
    const events = output.lines.flatMap((line) => (line.type === 'event' ? [line.event] : []));
    expect(output.lines.filter((line) => line.type === 'result')).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'AttachmentAdded',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
    expect(events[0]).toMatchObject({
      type: 'RunStarted',
      runId: result.runId,
      labels: { model: 'fake', studio: 'true' },
      config,
    });
    if (events[0]?.type !== 'RunStarted') throw new Error('RunStarted missing');
    expect(events[0].configHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(events.at(-1)).toMatchObject({ type: 'RunCompleted', summary: { ok: true } });
    expect(output.lines.every((line) => validateLine(line))).toBe(true);
    const recorded = (await readFile(result.file, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(recorded).toEqual(events);
    expect((await stored()).calls).toBe(1);
  });

  it.each([
    { how: 'abort', remaining: true },
    { how: 'eof', remaining: true },
    { how: 'abort', remaining: false },
    { how: 'eof', remaining: false },
  ] as const)('stops on $how with remaining cases: $remaining', async ({ how, remaining }) => {
    const request = runRequest({ prompt: 'draft', mode: 'hang' });
    if (remaining) request.cases = [...request.cases, { id: 'b', input: 'two' }];
    const child = start(request);
    // TASK_READY is emitted by the hanging task after TrialStarted, before it can settle.
    await Promise.race([
      child.ready,
      child.completion.then((earlyOutput) => {
        throw new Error(`child exited before ready: ${JSON.stringify(earlyOutput)}`);
      }),
    ]);
    if (how === 'abort') child.process.stdin.write('{"action":"abort"}\n');
    else child.process.stdin.end();
    const output = await child.completion;
    expect(output.code).toBe(0);
    completedRun(output);
    expect(output.lines).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({ type: 'TrialCompleted', outcome: 'error' }),
      }),
    );
    expect(
      output.lines.flatMap((line) =>
        line.type === 'event' &&
        ['TrialStarted', 'TrialCompleted', 'RunCompleted'].includes(line.event.type)
          ? [line.event.type]
          : [],
      ),
    ).toEqual(['TrialStarted', 'TrialCompleted', 'RunCompleted']);
    const lastEvent = output.lines.at(-2);
    if (!(lastEvent?.type === 'event' && lastEvent.event.type === 'RunCompleted')) {
      throw new Error('RunCompleted missing');
    }
    expect(lastEvent.event.summary.ok).toBe(false);
    expect(lastEvent.event.summary.stoppedBy).toBe('signal');
    if (remaining) {
      expect(output.lines).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({ type: 'CaseCompleted', caseId: 'b', outcome: 'skip' }),
        }),
      );
    }
    expect((await stored()).calls).toBe(1);
  });

  it('honors an abort sent immediately after the request', async () => {
    const request = runRequest({ prompt: 'draft', mode: 'hang' });
    request.cases = [...request.cases, { id: 'b', input: 'two' }];
    const child = start(`${JSON.stringify(request)}\n{"action":"abort"}`);
    const output = await child.completion;
    expect(output.code).toBe(0);
    expect(output.lines.at(-2)).toMatchObject({
      type: 'event',
      event: { type: 'RunCompleted', summary: { stoppedBy: 'signal' } },
    });
    expect((await stored()).calls ?? 0).toSatisfy((calls: unknown) => calls === 0 || calls === 1);
  });

  it('honors the configured run deadline', async () => {
    // This test exercises a real timeout; it does not assert an elapsed wall-clock time.
    const output = await start(
      runRequest({
        prompt: 'draft',
        mode: 'hang',
        options: { runTimeoutMs: 25 },
      }),
    ).completion;
    expect(output.lines[0]).toEqual({ type: 'timeout', ms: 25 });
    expect(validateLine(output.lines[0])).toBe(true);
    expect(output.code, JSON.stringify(output)).toBe(0);
    expect(output.lines.at(-2)).toMatchObject({
      type: 'event',
      event: { type: 'RunCompleted', summary: { stoppedBy: 'runTimeout', ok: false } },
    });
  });

  it('applies the finite default error limit and honors an explicit override', async () => {
    for (const [options, expected] of [
      [undefined, 10],
      [{ maxErrors: null }, 10],
      [{ maxErrors: 2 }, 2],
    ] as const) {
      await writeFile(store, JSON.stringify(initial));
      const config = { prompt: 'x', mode: 'error', retries: 20, ...(options ? { options } : {}) };
      const output = await start(runRequest(config)).completion;
      expect(output.code).toBe(0);
      expect(output.lines.at(-2)).toMatchObject({
        type: 'event',
        event: {
          type: 'RunCompleted',
          summary: { stoppedBy: 'maxErrors', ok: false },
        },
      });
      expect((await stored()).calls).toBe(expected);
    }
  });

  it('forwards a token budget and stops before starting another case', async () => {
    const request = runRequest({ prompt: 'x', mode: 'budget', options: { tokenBudget: 10 } });
    request.cases = [...request.cases, { id: 'b', input: 'two' }];
    const output = await start(request).completion;
    expect(output.code).toBe(0);
    expect(output.lines.at(-2)).toMatchObject({
      type: 'event',
      event: { type: 'RunCompleted', summary: { stoppedBy: 'tokenBudget', ok: false } },
    });
    expect((await stored()).calls).toBe(1);
  });

  it.each([
    ['empty selection', { prompt: 'x' }, [], 1, /no cases/],
    [
      'unreachable verdict',
      { prompt: 'x', required: 2 },
      initial.cases,
      1,
      /verdict needs 2 passes/,
    ],
  ])('refuses %s before any task call', async (_why, config, cases, trials, message) => {
    const request = { ...runRequest(config), cases, trials } as StudioRequest;
    const output = await start(request).completion;
    expect(output.code).toBe(1);
    expect(output.lines.every((line) => line.type !== 'event')).toBe(true);
    const result = output.lines.at(-1);
    if (!(result?.type === 'result' && !result.ok)) throw new Error('failure missing');
    expect(result.error.message).toMatch(message);
    expect((await stored()).calls).toBeUndefined();
  });

  it('saves config and normalized cases with their loaded values', async () => {
    const config = await start({
      protocol: 1,
      action: 'save',
      target: 'config',
      next: { prompt: 'new' },
      loaded: { prompt: 'saved' },
    }).completion;
    expect(config.code).toBe(0);
    expect(config.lines).toEqual([{ type: 'result', ok: true, value: { saved: true } }]);
    expect(await stored()).toMatchObject({
      config: { prompt: 'new' },
      configLoaded: { prompt: 'saved' },
    });
    const cases = await start({
      protocol: 1,
      action: 'save',
      target: 'cases',
      next: [{ id: 'b', input: 2, expected: null }],
      loaded: [{ id: 'a', input: 'one', tags: null }],
    }).completion;
    expect(cases.code).toBe(0);
    expect(cases.lines).toEqual([{ type: 'result', ok: true, value: { saved: true } }]);
    expect(await stored()).toMatchObject({
      cases: [{ id: 'b', input: 2 }],
      casesLoaded: initial.cases,
    });
  });

  it('refuses invalid cases before calling save, and read-only cases cannot be saved', async () => {
    const request: StudioRequest = {
      protocol: 1,
      action: 'save',
      target: 'cases',
      next: [{ id: 'b', input: 2, extra: true }],
      loaded: initial.cases,
    };
    const invalid = await start(request).completion;
    expect(invalid.code).toBe(1);
    expect(invalid.lines[0]).toMatchObject({
      type: 'result',
      ok: false,
      error: { name: 'TypeError' },
    });
    expect(await stored()).toEqual(initial);
    const readonly = await start(request, readonlyFixture).completion;
    expect(readonly.code).toBe(1);
    expect(readonly.lines[0]).toMatchObject({
      type: 'result',
      ok: false,
      error: { name: 'TypeError', message: 'cases.save is not available' },
    });
  });

  it.each([
    ['load', { protocol: 1, action: 'load' }, { prompt: 'x', mode: 'throw-load' }, 'load failed'],
    ['eval', runRequest, { prompt: 'x', mode: 'throw-eval' }, 'eval failed'],
    [
      'save',
      {
        protocol: 1,
        action: 'save',
        target: 'config',
        next: { prompt: 'x', mode: 'throw-save' },
        loaded: { prompt: 'old' },
      },
      initial.config,
      'save failed',
    ],
  ] as const)(
    'returns a failure and exits 1 when %s throws',
    async (_operation, request, config, message) => {
      await writeFile(store, JSON.stringify({ ...initial, config }));
      const actualRequest = typeof request === 'function' ? request(config) : request;
      const output = await start(actualRequest).completion;
      expect(output.code).toBe(1);
      expect(output.lines).toEqual([
        { type: 'result', ok: false, error: { name: 'Error', message } },
      ]);
      expect(validateLine(output.lines[0])).toBe(true);
    },
  );

  it('describes non-Error throws safely and rejects a non-JSON loaded config', async () => {
    await writeFile(
      store,
      JSON.stringify({ ...initial, config: { prompt: 'x', mode: 'throw-value' } }),
    );
    const thrown = await start({ protocol: 1, action: 'load' }).completion;
    expect(thrown.code).toBe(1);
    expect(thrown.lines).toEqual([
      { type: 'result', ok: false, error: { name: 'Error', message: '{}' } },
    ]);
    await writeFile(
      store,
      JSON.stringify({ ...initial, config: { prompt: 'x', mode: 'nan-load' } }),
    );
    const invalid = await start({ protocol: 1, action: 'load' }).completion;
    expect(invalid.code).toBe(1);
    expect(invalid.lines[0]).toMatchObject({
      type: 'result',
      ok: false,
      error: { name: 'TypeError' },
    });
  });

  it('rejects a loaded config whose JSON representation is not an object', async () => {
    await writeFile(
      store,
      JSON.stringify({ ...initial, config: { prompt: 'x', mode: 'scalar-json' } }),
    );
    const output = await start({ protocol: 1, action: 'load' }).completion;
    expect(output.code).toBe(1);
    expect(output.lines).toEqual([
      {
        type: 'result',
        ok: false,
        error: {
          name: 'TypeError',
          message: 'config.load result must be a JSON object, got 7',
        },
      },
    ]);
  });

  it('rejects unbranded exports and invalid request lines with one failure result', async () => {
    const invalidExport = await start({ protocol: 1, action: 'load' }, invalidFixture).completion;
    expect(invalidExport.code).toBe(1);
    expect(invalidExport.lines).toEqual([
      {
        type: 'result',
        ok: false,
        error: {
          name: 'TypeError',
          message: expect.stringContaining('another copy of @trialkit/studio'),
        },
      },
    ]);
    const badRequest = await start('{"protocol":2,"action":"load"}').completion;
    expect(badRequest.code).toBe(1);
    expect(badRequest.lines).toEqual([
      {
        type: 'result',
        ok: false,
        error: {
          name: 'TypeError',
          message: 'request.protocol must be 1, got 2',
        },
      },
    ]);
  });

  it('reports JSONL reporter failures instead of claiming a saved run', async () => {
    const notDirectory = join(dir, 'not-a-directory');
    await writeFile(notDirectory, 'file');
    const request = { ...runRequest(), dir: notDirectory } as StudioRequest;
    const output = await start(request).completion;
    expect(output.code).toBe(1);
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: expect.stringContaining('studio reporter failed:') },
    });
  });

  it('treats null run option fields as absent', async () => {
    const options = {
      labels: null,
      maxErrors: null,
      runTimeoutMs: null,
      tokenBudget: null,
      concurrency: null,
    };
    const output = await start(runRequest({ prompt: 'x', options })).completion;
    expect(output.code).toBe(0);
    const events = output.lines.flatMap((line) => (line.type === 'event' ? [line.event] : []));
    expect(events[0]).toMatchObject({ type: 'RunStarted', labels: { studio: 'true' } });
    expect(events.at(-1)).toMatchObject({ type: 'RunCompleted', summary: { ok: true } });
  });
  it.each([
    [{ labels: { studio: 3 } }, /labels.studio must be a string/],
    [{ signal: 'invalid' }, /runOptions: unknown field "signal"/],
    [{ concurrency: 0 }, /concurrency/],
    [{ tokenBudget: 0 }, /tokenBudget/],
  ])('refuses invalid run options %j', async (options, message) => {
    const output = await start(runRequest({ prompt: 'x', options })).completion;
    expect(output.code).toBe(1);
    const last = output.lines.at(-1);
    if (!(last?.type === 'result' && !last.ok)) throw new Error('failure missing');
    expect(last.error.message).toMatch(message);
    expect((await stored()).calls).toBeUndefined();
  });

  it.each([0, 2 ** 31])('refuses a run limit of %i without announcing it', async (runTimeoutMs) => {
    const output = await start(runRequest({ prompt: 'x', options: { runTimeoutMs } })).completion;
    expect(output.code).toBe(1);
    // The server refuses a timeout line with an invalid limit, which would hide the real error.
    expect(output.lines.some((line) => line.type === 'timeout')).toBe(false);
    const last = output.lines.at(-1);
    if (!(last?.type === 'result' && !last.ok)) throw new Error('failure missing');
    expect(last.error.message).toMatch(/runTimeoutMs/);
    expect((await stored()).calls).toBeUndefined();
  });
});
