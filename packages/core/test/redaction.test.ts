import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { createSuite, createTestSuite, startRun } from '../src/adapter.js';
import { isMisuse, misuseError } from '../src/errors.js';
import {
  consoleReporter,
  defineEval,
  infrastructureError,
  isInfrastructureError,
  omitPassingOutputs,
  type Redact,
  type RedactionRecord,
  runEval,
} from '../src/index.js';
import { jsonlFile, readRuns } from '../src/node/index.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, tempDir } from './helpers.js';
import {
  capCases,
  caseContext,
  expectedEvents,
  fixtureEval,
  redactFixture,
  runOptions,
  sentinel,
} from './redaction-fixture.js';

const marker = '[redaction failed]';
const misuseSummary = { ok: false, error: { errorClass: 'misuse', message: marker } };

it('matches the shared event fixture, once before fan-out, without changing results or hashes', async () => {
  const definition = fixtureEval();
  const baseline = memoryReporter();
  const before = await runEval(definition, { ...runOptions, reporters: [baseline] });
  const first = memoryReporter();
  const second = memoryReporter();
  const redact = vi.fn(redactFixture);
  const after = await runEval(definition, { ...runOptions, reporters: [first, second], redact });
  expect(after.reporterErrors).toEqual([]);
  expect(first.events).toEqual(second.events);
  expect(first.events).toHaveLength(expectedEvents.length);
  expect(first.events).toMatchObject(expectedEvents);
  expect(JSON.stringify(first.events)).not.toContain(sentinel);
  expect(redact.mock.calls.map(([record]) => record.type)).toEqual(
    expectedEvents
      .map(({ type }) => type)
      .filter((type) => !['CaseStarted', 'TrialStarted', 'RunCompleted'].includes(type)),
  );
  const context = redact.mock.calls.flatMap(([record]) => {
    if (record.type !== 'CaseCompleted') return [];
    const { expected, metadata } = record;
    return [
      { ...(expected !== undefined && { expected }), ...(metadata !== undefined && { metadata }) },
    ];
  });
  expect(context).toEqual(caseContext);
  expect(after.datasetHash).toBe(before.datasetHash);
  expect(first.events[0]).toMatchObject({ configHash: expect.stringMatching(/^sha256:/) });
  const originalStart = baseline.events[0];
  if (originalStart?.type !== 'RunStarted') throw new Error('missing baseline run start');
  expect(first.events[0]).toMatchObject({ configHash: originalStart.configHash });
  expect(after.cases.map(({ inputHash }) => inputHash)).toEqual(
    before.cases.map(({ inputHash }) => inputHash),
  );
  expect(after.cases.map(({ outcome }) => outcome)).toEqual(['fail', 'error']);
  expect(JSON.stringify(after.cases)).toContain(sentinel);
});

const trial = defineEval({
  name: 'privacy',
  dataset: { cases: [{ id: 'one', input: { secret: sentinel } }] },
  task(input, ctx) {
    ctx.attach('notes', { raw: sentinel });
    ctx.log(sentinel);
    ctx.addUsage({ inputTokens: 5 });
    ctx.traceId = sentinel;
    return input;
  },
  scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
});

it('does not call a recording hook in a programmatic run without reporters', async () => {
  const redact = vi.fn(redactFixture);
  const result = await runEval(trial, { reporters: [], redact });
  expect(result.summary.ok).toBe(true);
  expect(redact).not.toHaveBeenCalled();
});

it.each<[string, (record: RedactionRecord) => unknown]>([
  [
    'throw',
    () => {
      throw new Error(sentinel);
    },
  ],
  ['rejected promise', () => Promise.reject(new Error(sentinel))],
  ['non-finite JSON', (record) => ({ ...record, value: NaN })],
  ['changed attachment name', (record) => ({ ...record, name: 'other' })],
  [
    'class instance with toJSON',
    (record) => ({
      ...record,
      value: new (class {
        toJSON() {
          return 'valid-looking';
        }
      })(),
    }),
  ],
])('replaces only the affected attachment when its hook fails (%s)', async (_name, bad) => {
  const reporter = memoryReporter();
  const run = await runEval(trial, {
    reporters: [reporter],
    redact: (record) =>
      record.type === 'AttachmentAdded' && record.name === 'run'
        ? (bad(record) as RedactionRecord)
        : redactFixture(record),
  });
  expect(run.cases[0]).toMatchObject({ outcome: 'pass', passes: 1, errors: 0 });
  expect(run.summary).toMatchObject(misuseSummary);
  expect(run.summary.usage.inputTokens).toBe(5);
  expect(reporter.events.filter(({ type }) => type === 'AttachmentAdded')).toMatchObject([
    { name: 'notes', value: { raw: 'redacted' } },
    { name: 'trialkit.log.v1', value: { sequence: 1, message: 'redacted' } },
    { name: 'run', value: { input: marker, output: marker } },
  ]);
  expect(reporter.events.at(-1)).toMatchObject({ type: 'RunCompleted', summary: misuseSummary });
  expect(JSON.stringify(reporter.events)).not.toContain(sentinel);
});

it('retains original score verdicts and marks trial evidence when the hook changes a verdict', async () => {
  const reporter = memoryReporter();
  const result = await runEval(trial, {
    reporters: [reporter],
    redact(record) {
      return record.type === 'TrialCompleted'
        ? { ...record, scores: record.scores.map((score) => ({ ...score, pass: false })) }
        : record;
    },
  });
  expect(result.cases[0]?.outcome).toBe('pass');
  expect(result.summary).toMatchObject(misuseSummary);
  expect(reporter.events.find(({ type }) => type === 'TrialCompleted')).toMatchObject({
    outcome: 'pass',
    scores: [{ name: 'pass', value: 1, pass: true }],
    traceId: '',
  });
});

it('passes a detached copy to the hook and publishes a detached replacement', async () => {
  const reporter = memoryReporter();
  const redact: Redact = (record) => {
    if (record.type !== 'AttachmentAdded' || record.name !== 'run') return record;
    const value = record.value as { input: { secret: string }; output: { secret: string } };
    value.input.secret = 'public-input';
    value.output.secret = 'public-output';
    queueMicrotask(() => {
      value.input.secret = 'changed after return';
    });
    return record;
  };
  const result = await runEval(trial, { reporters: [reporter], redact });
  expect(result.cases[0]?.trials[0]?.attachments.at(-1)?.value).toEqual({
    input: { secret: sentinel },
    output: { secret: sentinel },
  });
  expect(
    reporter.events.find((event) => event.type === 'AttachmentAdded' && event.name === 'run'),
  ).toMatchObject({
    value: { input: { secret: 'public-input' }, output: { secret: 'public-output' } },
  });
});

it('refuses an async option and replaces labels safely if a policy changes label keys', async () => {
  const reporter = memoryReporter();
  const options = { reporters: [reporter], labels: { model: sentinel } };
  const asyncPolicy = (async (record: RedactionRecord) => record) as unknown as Redact;
  await expect(runEval(trial, { ...options, redact: asyncPolicy })).rejects.toThrow(
    /redact.*async/,
  );
  const result = await runEval(trial, {
    ...options,
    redact: (record) =>
      record.type === 'RunStarted' ? { ...record, labels: { other: 'public' } } : record,
  });
  expect(result.summary).toMatchObject(misuseSummary);
  expect(reporter.events[0]).toMatchObject({ type: 'RunStarted', labels: { model: marker } });
});

it('preserves case and check verdicts if their policies fail', async () => {
  const reporter = memoryReporter();
  const result = await runEval(fixtureEval(), {
    reporters: [reporter],
    redact(record) {
      if (record.type === 'CaseCompleted' || record.type === 'CheckCompleted')
        throw Error(sentinel);
      return redactFixture(record);
    },
  });
  expect(reporter.events.filter(({ type }) => type === 'CaseCompleted')).toMatchObject([
    { outcome: 'fail', reason: marker },
    { outcome: 'error', reason: marker },
  ]);
  expect(result.checks).toMatchObject([
    { name: 'coverage', outcome: 'fail', reason: `${sentinel} check` },
  ]);
  expect(reporter.events.find(({ type }) => type === 'CheckCompleted')).toMatchObject({
    name: 'coverage',
    outcome: 'fail',
    reason: marker,
    data: marker,
  });
  expect(result.summary).toMatchObject(misuseSummary);
  expect(JSON.stringify(reporter.events)).not.toContain(sentinel);
});

it('keeps the passing verdict and does not retry if the policy fails', async () => {
  for (const type of ['CaseCompleted', 'TrialCompleted']) {
    const result = await runEval(
      { ...trial, errorRetries: 1 },
      {
        reporters: [memoryReporter()],
        redact(record) {
          if (record.type === type) throw Error(sentinel);
          return record;
        },
      },
    );
    expect(result.summary).toMatchObject(misuseSummary);
    expect(result.cases[0]).toMatchObject({ outcome: 'pass' });
    expect(result.cases[0]?.trials).toHaveLength(1);
  }
});

it('does not invoke thenables or accessors and observes native rejections in invalid output', async () => {
  const neither = vi.fn(() => {
    throw Error(sentinel);
  });
  const report = memoryReporter();
  const result = await runEval(trial, {
    reporters: [report],
    redact(record) {
      if (record.type !== 'AttachmentAdded') return redactFixture(record);
      const foreign: object = runInNewContext('Promise.reject(Error("private rejection"))');
      Object.defineProperty(foreign, 'then', { get: neither });
      return Promise.resolve({
        ...record,
        value: [Object.defineProperty({}, 'then', { get: neither }), foreign],
      }) as unknown as RedactionRecord;
    },
  });
  expect(neither).not.toHaveBeenCalled();
  expect(result.summary).toMatchObject(misuseSummary);
  expect(report.events.find(({ type }) => type === 'AttachmentAdded')).toMatchObject({
    value: marker,
  });
  expect(JSON.stringify(report.events)).not.toContain(sentinel);
});

it('refuses a top-level thenable without reading its then property', async () => {
  const readThen = vi.fn(() => () => {});
  const returned = Object.defineProperty({}, 'then', { get: readThen });
  const result = await runEval(trial, {
    reporters: [memoryReporter()],
    redact: (record) => (record.type === 'TrialCompleted' ? (returned as RedactionRecord) : record),
  });
  expect(result.summary).toMatchObject(misuseSummary);
  expect(readThen).not.toHaveBeenCalled();
});

it('derives case and adapter diagnostics from the same sanitized trial evidence', async () => {
  const redact: Redact = (record) =>
    record.type === 'CaseCompleted' ? record : redactFixture(record);
  const lines: string[] = [];
  const definition = fixtureEval();
  const suite = createSuite(definition, {
    redact,
    reporters: [consoleReporter({ verbose: true, write: (line) => lines.push(line) })],
  });
  const reports = [];
  for (const test of isolatedTests(suite)) reports.push(await test.run());
  await suite.close();
  const shown = reports.map((report) => ({
    ...report,
    error:
      report.status === 'fail'
        ? { message: report.error.message, cause: String(report.error.cause) }
        : undefined,
  }));
  expect(JSON.stringify(shown)).toContain('redacted score');
  expect(JSON.stringify(shown)).toContain('redacted cause');
  expect(JSON.stringify(shown)).toContain('redacted check');
  expect(JSON.stringify(shown)).toContain('redacted log');
  expect(JSON.stringify(shown)).not.toContain(sentinel);
  expect(lines.join('\n')).toContain('redacted score');
  expect(lines.join('\n')).toContain('redacted error');
  expect(lines.join('\n')).not.toContain(sentinel);
});

it('does not hand the original test-body error or logs to a runner without reporters', async () => {
  const redact: Redact = (record) => {
    if (record.type === 'AttachmentAdded') return redactFixture(record);
    if (record.type !== 'TrialCompleted') return record;
    return {
      ...record,
      scores: record.scores.map((score) =>
        score.name === 'score' ? { ...score, reason: 'redacted assertion' } : score,
      ),
    };
  };
  const suite = createTestSuite(
    'native-body',
    { task: trial.task, reporters: [], redact },
    (evalIt) => {
      evalIt('one', async (ctx) => {
        const output = await ctx.run({ secret: sentinel });
        await ctx.score(
          {
            name: 'score',
            version: '1',
            score: () => ({ pass: false, value: 0, reason: `${sentinel} assertion` }),
          },
          output,
        );
      });
    },
  );
  const [test] = isolatedTests(suite);
  if (test === undefined) throw new Error('missing suite test');
  const report = await test.run();
  await suite.close();
  if (report.status !== 'fail') throw new Error('expected a quality failure');
  expect(report.error.message).toContain('redacted assertion');
  expect(report.error.stack).not.toContain(sentinel);
  expect(JSON.stringify(report.case?.logs)).toContain('redacted');
  expect(JSON.stringify(report.case?.logs)).not.toContain(sentinel);
  expect(report.error.message).not.toContain(sentinel);
});

it('redacts the filter error and reporter diagnostics handed to a runner', async () => {
  const suite = createSuite(trial, {
    redact: redactFixture,
    filter: () => {
      throw new Error(`${sentinel} filter`);
    },
    reporters: [
      {
        onEvent() {},
        close() {
          throw new Error(`${sentinel} delivery`);
        },
      },
    ],
  });
  const [test] = isolatedTests(suite);
  if (test === undefined) throw new Error('missing suite test');
  await expect(test.run()).rejects.toThrow('redacted filter');
  const end = await suite.close().catch((error: unknown) => String(error));
  expect(end).toContain('reporter delivery failed');
  expect(end).toContain('stopped early by error');
  expect(end).not.toContain(sentinel);
});

it.each([false, true])(
  'keeps the filter error classification when the policy fails: %s',
  async (invalid) => {
    const report = memoryReporter();
    const suite = createSuite(trial, {
      filter: () => {
        throw infrastructureError(sentinel);
      },
      reporters: [report],
      redact(record) {
        if (record.type !== 'Diagnostic') return redactFixture(record);
        if (invalid) throw new Error(sentinel);
        return { ...record, error: { name: 'Error', message: 'safe filter error' } };
      },
    });
    const [test] = isolatedTests(suite);
    if (test === undefined) throw new Error('missing suite test');
    const error: unknown = await test.run().catch((caught: unknown) => caught);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error).toMatchObject({ message: invalid ? marker : 'safe filter error' });
    await expect(suite.close()).rejects.toThrow('stopped early by error');
    const completed = report.events.at(-1);
    if (completed?.type !== 'RunCompleted') throw new Error('missing terminal event');
    expect(completed.summary).toMatchObject({ ok: false, stoppedBy: 'error' });
    expect(completed.summary.error).toEqual(invalid ? misuseSummary.error : undefined);
  },
);

it('keeps a filter error classified as misuse after redacting it', async () => {
  const suite = createSuite(trial, {
    filter: () => {
      throw misuseError(`${sentinel} wrong call`);
    },
    reporters: [memoryReporter()],
    redact: redactFixture,
  });
  const [test] = isolatedTests(suite);
  if (test === undefined) throw new Error('missing suite test');
  const error: unknown = await test.run().catch((caught: unknown) => caught);
  expect(isMisuse(error)).toBe(true);
  expect(error).toMatchObject({ message: 'redacted wrong call' });
  await expect(suite.close()).rejects.toThrow('stopped early by error');
});

it('lets the hook replace task metrics and see detached case context without recording it', async () => {
  const report = memoryReporter();
  const definition = {
    ...trial,
    dataset: {
      cases: [
        {
          id: 'one',
          input: { secret: sentinel },
          expected: sentinel,
          metadata: { note: sentinel },
        },
      ],
    },
    task(input: { secret: string }, ctx: Parameters<typeof trial.task>[1]) {
      ctx.metric(sentinel, 19);
      return input;
    },
  };
  const hook = vi.fn((record: RedactionRecord): RedactionRecord => {
    if (record.type === 'TrialCompleted') return { ...record, metrics: { public: 0 } };
    return redactFixture(record);
  });
  await runEval(definition, { reporters: [report], redact: hook });
  expect(hook.mock.calls.find(([record]) => record.type === 'CaseCompleted')?.[0]).toMatchObject({
    expected: sentinel,
    metadata: { note: sentinel },
  });
  expect(report.events.find(({ type }) => type === 'TrialCompleted')).toHaveProperty('metrics', {
    public: 0,
  });
  expect(report.events.find(({ type }) => type === 'CaseCompleted')).not.toHaveProperty('metadata');
  expect(JSON.stringify(report.events)).not.toContain(sentinel);
});

it('writes the omission marker for a pass and retains the failing output in JSONL', async () => {
  const dir = await tempDir();
  const result = await runEval(
    defineEval({
      name: 'omit-recorded-output',
      dataset: {
        cases: [
          { id: 'pass', input: 'correct' },
          { id: 'fail', input: 'wrong' },
        ],
      },
      task: (input) => input,
      scorers: [
        {
          name: 'check',
          version: '1',
          score({ output }) {
            const pass = output === 'correct';
            return { pass, value: Number(pass) };
          },
        },
      ],
    }),
    { reporters: [jsonlFile({ dir })], redact: omitPassingOutputs() },
  );
  expect(result.reporterErrors).toEqual([]);
  const files = [];
  for await (const file of readRuns([dir], { attachments: ['run'] })) files.push(file);
  expect(files[0]?.runs[0]?.attachments).toMatchObject([
    { caseId: 'pass', value: { input: 'correct', output: '[output omitted]' } },
    { caseId: 'fail', value: { input: 'wrong', output: 'wrong' } },
  ]);
});

it('keeps a skipped trial private and marks a failed attachment replacement without unskipping it', async () => {
  const definition = {
    ...trial,
    task: (_input: unknown, ctx: Parameters<typeof trial.task>[1]) => {
      ctx.log(sentinel);
      ctx.skip(sentinel);
    },
  };
  const reporter = memoryReporter();
  const ran = await runEval(definition, { reporters: [reporter], redact: redactFixture });
  expect(ran.cases[0]?.outcome).toBe('skip');
  expect(reporter.events.some(({ type }) => type === 'TrialCompleted')).toBe(false);
  expect(JSON.stringify(reporter.events)).not.toContain(sentinel);
  const rejected = await runEval(definition, {
    reporters: [reporter],
    redact(record) {
      if (record.type === 'AttachmentAdded' && record.name === 'trialkit.log.v1')
        throw Error(sentinel);
      return redactFixture(record);
    },
  });
  expect(rejected.cases[0]).toMatchObject({ outcome: 'skip', trials: [] });
  expect(rejected.summary).toMatchObject(misuseSummary);
  expect(reporter.events.filter(({ type }) => type === 'AttachmentAdded').at(-1)).toMatchObject({
    value: { sequence: 1, message: marker },
  });
  expect(JSON.stringify(reporter.events)).not.toContain(sentinel);
});

it('keeps a failed pre-start skip hook ingestible without inventing a case start', async () => {
  const report = memoryReporter();
  const result = await runEval(
    {
      ...trial,
      dataset: { cases: [{ id: 'skip', input: { secret: sentinel }, skip: sentinel }] },
    },
    {
      reporters: [report],
      redact(record) {
        if (record.type === 'CaseCompleted') throw Error(sentinel);
        return record;
      },
    },
  );
  expect(report.events.map(({ type }) => type)).toEqual([
    'RunStarted',
    'CaseCompleted',
    'RunCompleted',
  ]);
  expect(report.events[1]).toMatchObject({
    outcome: 'skip',
    reason: marker,
    passes: 0,
    failures: 0,
    errors: 0,
  });
  expect(result.cases[0]).toMatchObject({ outcome: 'skip', reason: sentinel });
  expect(result.summary).toMatchObject(misuseSummary);
});

it('supplies case context from the registered snapshot without re-reading caller data', async () => {
  const serialize = vi.fn((key?: string) => {
    if (key !== undefined) throw new Error('caller serializer must not run during redaction');
    return { value: `${sentinel} expected` };
  });
  const readMetadata = vi.fn(() => `${sentinel} metadata`);
  const expected = { toJSON: serialize };
  const metadata = Object.defineProperty({}, 'note', { enumerable: true, get: readMetadata });
  const reporter = memoryReporter();
  const redact = vi.fn((record: RedactionRecord) =>
    record.type === 'CaseCompleted'
      ? { ...record, expected: Promise.reject(new Error(sentinel)) }
      : redactFixture(record),
  );
  const result = await runEval(
    {
      ...trial,
      dataset: { cases: [{ id: 'one', input: { secret: sentinel }, expected, metadata }] },
    },
    { reporters: [reporter], redact },
  );
  expect(result.summary.ok).toBe(true);
  expect(serialize.mock.calls).toEqual([[]]);
  expect(readMetadata).toHaveBeenCalledTimes(1);
  expect(redact.mock.calls.find(([record]) => record.type === 'CaseCompleted')?.[0]).toMatchObject({
    expected: { value: `${sentinel} expected` },
    metadata: { note: `${sentinel} metadata` },
  });
  expect(reporter.events.find(({ type }) => type === 'CaseCompleted')).not.toHaveProperty(
    'expected',
  );
});

it('leaves event bytes and set-check inputs unchanged with an identity hook', async () => {
  function stable(value: unknown): string {
    return JSON.stringify(value, (key, current: unknown) =>
      ['runId', 'time', 'durationMs', 'offsetMs'].includes(key) ? undefined : current,
    );
  }
  async function play(redact: Redact | undefined) {
    const report = memoryReporter();
    const read = vi.fn((cases: unknown) => {
      return { pass: true, value: 1, data: stable(cases) };
    });
    const suite = createTestSuite(
      'identity-redaction',
      {
        ...runOptions,
        task: trial.task,
        reporters: [report],
        redact,
        checks: [{ name: 'compare evidence', evaluate: read }],
      },
      (evalIt) => {
        evalIt('wrong', async (ctx) => {
          const output = await ctx.run({ secret: sentinel });
          await ctx.score(
            {
              name: 'rule',
              version: '1',
              score: () => ({ pass: false, value: 0, reason: sentinel, data: { output } }),
            },
            output,
          );
        });
      },
    );
    for (const test of isolatedTests(suite)) await test.run();
    await suite.close();
    return { events: stable(report.events), checks: stable(read.mock.calls) };
  }
  expect(await play((record) => record)).toEqual(await play(undefined));
});

it('emits a redacted ordinary attachment even when its trial never settles', async () => {
  const entered = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<void>();
  const definition = {
    ...trial,
    task: async (input: { secret: string }, ctx: Parameters<typeof trial.task>[1]) => {
      ctx.attach('notes', sentinel);
      entered.resolve();
      await exit.promise;
      return input;
    },
  };
  const reporter = memoryReporter();
  const redact = vi.fn(redactFixture);
  const run = await startRun(definition, { reporters: [reporter], redact });
  const [row] = run.cases;
  if (row === undefined) throw new Error('missing case');
  const pending = run.runCase(row);
  await entered.promise;
  await run.finish();
  exit.resolve();
  await pending;
  expect(reporter.events.map(({ type }) => type)).toEqual([
    'RunStarted',
    'CaseStarted',
    'TrialStarted',
    'AttachmentAdded',
    'RunCompleted',
  ]);
  expect(redact.mock.calls.map(([record]) => record.type)).toEqual([
    'RunStarted',
    'AttachmentAdded',
  ]);
  expect(reporter.events[3]).toMatchObject({ value: 'redacted' });
});

it('preserves concurrent identity history apart from the deferred run attachments', async () => {
  async function history(redact: Redact | undefined) {
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    const afterA = Promise.withResolvers<void>();
    const bDone = Promise.withResolvers<void>();
    const dir = await tempDir();
    const path = `${dir}/run.jsonl`;
    await runEval(
      defineEval({
        ...trial,
        dataset: {
          cases: [
            { id: 'a', input: { secret: 'a' } },
            { id: 'b', input: { secret: 'b' } },
          ],
        },
        async task(input: { secret: string }, ctx: Parameters<typeof trial.task>[1]) {
          if (input.secret === 'a') {
            ctx.attach('notes', 'a-1');
            a.resolve();
            await b.promise;
            ctx.attach('notes', 'a-2');
            afterA.resolve();
            await bDone.promise;
          } else {
            await a.promise;
            ctx.attach('notes', 'b-1');
            b.resolve();
            await afterA.promise;
          }
          return input;
        },
      }),
      {
        reporters: [
          jsonlFile({ path }),
          {
            onEvent(event) {
              if (event.type === 'CaseCompleted' && event.caseId === 'b') bDone.resolve();
            },
          },
        ],
        concurrency: 2,
        redact,
      },
    );
    const text = await readFile(path, 'utf8');
    const events = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const run = (event: Record<string, unknown>) =>
      event['type'] === 'AttachmentAdded' && event['name'] === 'run';
    const stable = (rows: readonly unknown[]) =>
      JSON.stringify(rows, (key, value: unknown) =>
        ['time', 'runId', 'durationMs'].includes(key) ? undefined : value,
      );
    return {
      notes: events.filter((event) => event['name'] === 'notes').map((event) => event['value']),
      other: stable(events.filter((event) => !run(event))),
      runs: stable(events.filter(run)),
      settled: events.every(
        (event, i) =>
          !run(event) ||
          (events[i + 1]?.['type'] === 'TrialCompleted' &&
            events[i + 1]?.['caseId'] === event['caseId']),
      ),
    };
  }
  const plain = await history(undefined);
  const redacted = await history((record) => record);
  expect(redacted.notes).toEqual(['a-1', 'b-1', 'a-2']);
  expect(redacted).toEqual({ ...plain, settled: true });
});

it('masks a thrown native rejection without reporting its reason', async () => {
  const result = await runEval(trial, {
    reporters: [memoryReporter()],
    redact(record) {
      if (record.type === 'TrialCompleted') throw Promise.reject(new Error(sentinel));
      return redactFixture(record);
    },
  });
  expect(result.summary).toMatchObject(misuseSummary);
});

it('does not inspect a non-promise thrown by a policy', async () => {
  const ownKeys = vi.fn(() => []);
  const result = await runEval(trial, {
    reporters: [memoryReporter()],
    redact(record) {
      if (record.type === 'TrialCompleted') throw new Proxy({}, { ownKeys });
      return redactFixture(record);
    },
  });
  expect(ownKeys).not.toHaveBeenCalled();
  expect(result.summary).toMatchObject(misuseSummary);
});

it('emits the normalized replacement span, not the unchecked input', async () => {
  const reporter = memoryReporter();
  await runEval(trial, {
    reporters: [reporter],
    redact(record) {
      if (record.type === 'TrialCompleted') {
        return {
          ...record,
          spans: [{ name: 'safe', spanId: 'one', status: 'ok', attributes: {}, start: null }],
        } as unknown as RedactionRecord;
      }
      return redactFixture(record);
    },
  });
  const event = reporter.events.find(({ type }) => type === 'TrialCompleted');
  expect(event).toHaveProperty('spans', [
    { name: 'safe', spanId: 'one', status: 'ok', attributes: {} },
  ]);
});

it.each(capCases)(
  'applies the shared output policy to $outcome with cap $maxChars',
  ({ outcome, value, maxChars, expected }) => {
    const record = { type: 'AttachmentAdded', name: 'run', value, outcome } as const;
    expect(omitPassingOutputs({ maxChars })(record)).toEqual({ ...record, value: expected });
  },
);

it.each([-1, 1.5, NaN, Infinity])('refuses an invalid cap: %s', (maxChars) => {
  expect(() => omitPassingOutputs({ maxChars })).toThrow(/maxChars/);
});
