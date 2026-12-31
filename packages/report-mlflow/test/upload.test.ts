import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type EvalDefinition, type EvalmanyEvent, runEval } from '@evalmany/core';
import { startRun } from '@evalmany/core/adapter';
import { jsonlFile } from '@evalmany/core/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import { mlflowReporter } from '../src/index.js';
import * as node from '../src/node/index.js';
import { uploadJsonl } from '../src/node/index.js';
import { errorReply, type FakeMlflow, fakeMlflow, latestMetrics } from './fake-mlflow.js';
import { capitals, eventOf, exact, host, onlyRun, recorder } from './helpers.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'evalmany-mlflow-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function server(): FakeMlflow {
  return fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
}

function options(fake: FakeMlflow) {
  return { host, experimentId: '7', fetch: fake.fetch } as const;
}

/** A small eval that has a trace on each trial. */
function animals(): EvalDefinition<string, string, string> {
  return {
    name: 'animals',
    dataset: {
      id: 'animals-v1',
      cases: [
        { id: 'cat', input: 'cat', expected: 'cat', tags: ['pets'] },
        { id: 'lion', input: 'lion', expected: 'lion', tags: ['wild'] },
      ],
    },
    task: async (input, ctx) => {
      ctx.traceId = `tr-animals-${ctx.caseId}`;
      return input;
    },
    scorers: [exact],
  };
}

/** Runs the eval with the `jsonlFile` reporter, as an app does, and keeps the events. */
async function record(
  definition: EvalDefinition<string, string, string>,
  into: string = dir,
): Promise<{ events: EvalmanyEvent[]; file: string }> {
  const events = recorder();
  const result = await runEval(definition, {
    labels: { model: 'fake:model' },
    reporters: [events, jsonlFile({ dir: into })],
  });
  expect(result.reporterErrors).toEqual([]);
  const files = (await readdir(into)).filter((name) => name.includes(result.runId));
  return { events: events.events, file: join(into, files[0] ?? 'missing') };
}

/** What a request says, without the URL and the headers. */
function requests(fake: FakeMlflow) {
  return fake.calls.map(({ method, path, query, body }) => ({ method, path, query, body }));
}

describe('uploadJsonl', () => {
  it('sends the run of a file that runEval and jsonlFile wrote, in the same requests as the reporter', async () => {
    const { events } = await record(capitals());
    const uploaded = server();
    const live = server();

    const result = await uploadJsonl([dir], options(uploaded));
    const reporter = mlflowReporter(options(live));
    for (const event of events) await reporter.onEvent(event);

    expect(result).toEqual({
      runs: [{ runId: eventOf(events, 'RunStarted').runId, mlflowRunId: 'run-1' }],
      skipped: [],
    });
    // create, two calls of log-batch, update, and one call for each of the 13 assessments.
    expect(uploaded.calls).toHaveLength(4 + 13);
    expect(requests(uploaded)).toEqual(requests(live));
    expect(latestMetrics(onlyRun(uploaded))['cases.pass']).toBe(3);
    expect(uploaded.assessments).toHaveLength(13);
  });

  it('recovers core history when finish cuts off an active case', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const definition: EvalDefinition<string, string, string> = {
      ...animals(),
      trials: 2,
      earlyStop: false,
      async task(input, ctx) {
        if (input === 'lion' && ctx.trial === 2) {
          entered.resolve();
          await release.promise;
        }
        ctx.traceId = `tr-${input}-${ctx.trial}`;
        return input === 'cat' ? 'wrong' : input;
      },
    };
    const live = server();
    const file = join(dir, 'cutoff.jsonl');
    const run = await startRun(definition, {
      reporters: [jsonlFile({ path: file }), mlflowReporter(options(live))],
    });
    const [closed, open] = definition.dataset.cases;
    if (closed === undefined || open === undefined) throw new Error('missing fixture cases');
    expect((await run.runCase(closed)).outcome).toBe('fail');
    const pending = run.runCase(open);
    try {
      await entered.promise;
      const result = await run.finish();
      expect(result.reporterErrors).toEqual([]);
      expect(result.cases.map((item) => item.caseId)).toEqual(['cat']);
    } finally {
      release.resolve();
      await pending;
    }

    const uploaded = server();
    expect(await uploadJsonl([file], options(uploaded))).toEqual({
      runs: [{ runId: run.id, mlflowRunId: 'run-1' }],
      skipped: [],
    });
    expect(requests(uploaded)).toEqual(requests(live));
    expect(onlyRun(uploaded).status).toBe('FINISHED');
    expect(latestMetrics(onlyRun(uploaded))).toMatchObject({
      'cases.fail': 1,
      'cases.pass_rate': 0,
      'trials.pass_rate': 0,
    });
    expect(uploaded.assessments).toHaveLength(3);
    const events = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)) as EvalmanyEvent[];
    expect(events.at(-1)).toMatchObject({ type: 'RunCompleted', openCaseIds: ['lion'] });
    expect(
      events.flatMap((event) =>
        event.type === 'TrialCompleted' && event.caseId === 'lion' ? [event.trial] : [],
      ),
    ).toEqual([1]);
    for (const openCaseIds of [[], ['lion', 'lion']]) {
      const invalid = join(dir, 'invalid.jsonl');
      await writeFile(
        invalid,
        [...events.slice(0, -1), { ...events.at(-1), openCaseIds }]
          .map((event) => `${JSON.stringify(event)}\n`)
          .join(''),
      );
      const fake = server();
      const result = await uploadJsonl([invalid], options(fake));
      expect(result.skipped[0]?.reason).toContain('RunCompleted.openCaseIds');
      expect(fake.calls).toEqual([]);
    }
  });

  it('sends each run of several files, in the order of the file names', async () => {
    const first = await record(animals());
    const second = await record(capitals());
    const fake = server();

    const result = await uploadJsonl([dir], options(fake));

    expect(result.skipped).toEqual([]);
    // animals.<id>.jsonl comes before capitals.<id>.jsonl.
    expect(result.runs).toEqual([
      { runId: eventOf(first.events, 'RunStarted').runId, mlflowRunId: 'run-1' },
      { runId: eventOf(second.events, 'RunStarted').runId, mlflowRunId: 'run-2' },
    ]);
    expect(fake.runs.map((run) => run.tags.get('evalmany.eval'))).toEqual(['animals', 'capitals']);
  });

  it('takes the files that it is given, and the .jsonl files under a directory, at any depth', async () => {
    const direct = await record(animals(), join(dir, 'direct'));
    await record(capitals(), join(dir, 'nested', 'deeper'));
    await writeFile(join(dir, 'nested', 'notes.txt'), 'not a result');
    await writeFile(join(dir, 'nested', 'results.json'), '{}');
    const fake = server();

    const result = await uploadJsonl([direct.file, join(dir, 'nested')], options(fake));

    expect(result.skipped).toEqual([]);
    expect(fake.runs.map((run) => run.tags.get('evalmany.eval')).sort()).toEqual([
      'animals',
      'capitals',
    ]);
  });

  it('sends a file once when it is named twice', async () => {
    const { file } = await record(animals());
    const fake = server();

    const result = await uploadJsonl([file, dir, file], options(fake));

    expect(result.runs).toHaveLength(1);
    expect(result.skipped).toEqual([]);
  });

  it('looks the experiment up once for all the runs', async () => {
    await record(animals());
    await record(capitals());
    const fake = fakeMlflow();

    const result = await uploadJsonl([dir], { host, experimentName: 'nightly', fetch: fake.fetch });

    expect(result.runs).toHaveLength(2);
    expect(
      fake.calls.filter((call) => call.path.endsWith('/experiments/get-by-name')),
    ).toHaveLength(1);
    expect(fake.calls.filter((call) => call.path.endsWith('/experiments/create'))).toHaveLength(1);
  });

  it('reads a file with a byte order mark and Windows line endings', async () => {
    const { file } = await record(animals());
    const text = await readFile(file, 'utf8');
    const windows = join(dir, 'windows.txt');
    await writeFile(windows, `\uFEFF${text.replaceAll('\n', '\r\n')}`);
    await rm(file);
    const fake = server();

    const result = await uploadJsonl([windows], options(fake));

    expect(result.runs).toHaveLength(1);
    expect(result.skipped).toEqual([]);
  });

  it('ignores blank lines', async () => {
    const { file } = await record(animals());
    const text = await readFile(file, 'utf8');
    await writeFile(file, `\n${text.replaceAll('\n', '\n\n')}`);
    const fake = server();

    const result = await uploadJsonl([file], options(fake));

    expect(result.runs).toHaveLength(1);
  });

  it('accepts an intact early-stopped history and unknown optional fields', async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL('../../../spec/fixtures/mlflow/budget-stop.json', import.meta.url),
        'utf8',
      ),
    ) as { events: EvalmanyEvent[] };
    const file = join(dir, 'stopped.jsonl');
    await writeFile(
      file,
      `${fixture.events.map((event) => JSON.stringify({ ...event, future: { accepted: true } })).join('\n')}\n`,
    );
    const fake = server();
    const result = await uploadJsonl([file], options(fake));
    expect(result.skipped).toEqual([]);
    expect(result.runs).toHaveLength(1);
    expect(onlyRun(fake).status).toBe('FINISHED');
  });
});

interface HistoryMutation {
  name: string;
  remove?: string;
  removeType?: string;
  trial?: number;
  source?: string;
  valid?: boolean;
  trialRate?: number | null;
  caseRate?: number | null;
  usageMetrics?: Record<string, number>;
  recover?: boolean;
  duplicate?: string;
  duplicateType?: 'CheckCompleted';
  late?: string;
  lateType?: 'TrialStarted' | 'TrialCompleted';
  replaceTrial?: string;
  voteLess?: string;
  field?: string;
  fieldType?: 'RunStarted' | 'TrialCompleted';
  value?: unknown;
  reason?: string;
}

function mutateTrialHistory(
  events: Record<string, unknown>[],
  mutation: HistoryMutation,
): Record<string, unknown>[] {
  if (mutation.late) {
    const index = events.findIndex(
      (event) => event['type'] === 'CaseCompleted' && event['caseId'] === mutation.late,
    );
    const trial = events.find(
      (event) => event['type'] === mutation.lateType && event['caseId'] === mutation.late,
    );
    events.splice(index + 1, 0, { ...trial, trial: 3, time: events[index]?.['time'] });
    return events;
  }
  if (mutation.replaceTrial) {
    const trial = events.find(
      (event) =>
        event['type'] === 'TrialCompleted' &&
        event['caseId'] === mutation.replaceTrial &&
        event['trial'] === 2,
    );
    if (trial) trial['trial'] = 1;
    return events;
  }
  if (!mutation.voteLess) return events;
  const kept = events.filter(
    (event) =>
      event['caseId'] !== mutation.voteLess ||
      (event['type'] !== 'TrialStarted' && event['type'] !== 'TrialCompleted'),
  );
  const completed = kept.find(
    (event) => event['type'] === 'CaseCompleted' && event['caseId'] === mutation.voteLess,
  );
  if (completed) completed['passes'] = 0;
  return kept;
}

function mutateHistory(
  original: Record<string, unknown>[],
  mutation: HistoryMutation,
): Record<string, unknown>[] {
  let events = original;
  if (mutation.remove)
    events = events.filter(
      (event) =>
        event['type'] !== (mutation.removeType ?? 'CaseCompleted') ||
        (event['caseId'] ?? event['name']) !== mutation.remove ||
        (mutation.trial !== undefined && event['trial'] !== mutation.trial),
    );
  if (mutation.duplicate) {
    const index = events.findIndex(
      (event) =>
        event['type'] === (mutation.duplicateType ?? 'CaseCompleted') &&
        (event['caseId'] ?? event['name']) === mutation.duplicate,
    );
    events.splice(index, 0, { ...events[index] });
  }
  events = mutateTrialHistory(events, mutation);
  if (mutation.field) {
    const type = mutation.fieldType ?? 'RunCompleted';
    let target = events.find((event) => event['type'] === type) as Record<string, unknown>;
    const keys = mutation.field.split('.');
    for (const key of keys.slice(0, -1)) target = target[key] as Record<string, unknown>;
    target[keys.at(-1) as string] = mutation.value;
  }
  return events;
}

async function checkRecovery(
  file: string,
  intact: string,
  fake: FakeMlflow,
  runId: unknown,
  diagnostic: string | undefined,
): Promise<void> {
  const restored = join(dir, 'b.jsonl');
  await writeFile(restored, intact);
  const result = await uploadJsonl([dir], options(fake));
  expect(result.runs).toEqual([]);
  expect(result.skipped).toHaveLength(2);
  expect(result.skipped[0]?.file).toBe(file);
  expect(result.skipped[0]?.reason).toContain(diagnostic);
  expect(result.skipped[1]).toEqual({ file: restored, reason: `run ${runId} is also in ${file}` });
  expect(fake.calls).toEqual([]);
  expect(await uploadJsonl([restored], options(fake))).toEqual({
    runs: [{ runId, mlflowRunId: 'run-1' }],
    skipped: [],
  });
  expect(onlyRun(fake).status).toBe('FINISHED');
}

function checkHistoryMetrics(fake: FakeMlflow, mutation: HistoryMutation): void {
  expect(fake.calls.at(-1)?.body).toMatchObject({ status: 'FINISHED' });
  const metrics = latestMetrics(onlyRun(fake));
  expect(metrics['trials.pass_rate']).toBe(mutation.trialRate ?? undefined);
  if (mutation.caseRate !== undefined)
    expect(metrics['cases.pass_rate']).toBe(mutation.caseRate ?? undefined);
  if (mutation.usageMetrics !== undefined) {
    expect(
      Object.fromEntries(
        Object.entries(metrics).filter(([key]) => key.startsWith('tokens.') || key === 'cost'),
      ),
    ).toEqual(mutation.usageMetrics);
  }
}

describe('uploadJsonl skips', () => {
  it.each(
    JSON.parse(
      readFileSync(
        new URL('../../../spec/fixtures/mlflow-invalid-histories.json', import.meta.url),
        'utf8',
      ),
    ) as HistoryMutation[],
  )('validates history: $name before uploading', async (mutation) => {
    const source = mutation.source ?? 'mlflow/mixed-outcomes.json';
    const contents = await readFile(
      new URL(`../../../spec/fixtures/${source}`, import.meta.url),
      'utf8',
    );
    const original = (
      source.endsWith('.jsonl')
        ? contents
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : JSON.parse(contents).events
    ) as Record<string, unknown>[];
    const intact = mutation.recover
      ? `${original.map((event) => JSON.stringify(event)).join('\n')}\n`
      : undefined;
    const events = mutateHistory(original, mutation);
    const file = join(dir, 'a.jsonl');
    await writeFile(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const fake = server();
    const result = await uploadJsonl([file], options(fake));
    if (mutation.valid) {
      expect(result.skipped).toEqual([]);
      expect(result.runs).toHaveLength(1);
      checkHistoryMetrics(fake, mutation);
      return;
    }
    expect(result.runs).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.file).toBe(file);
    expect(result.skipped[0]?.reason).toContain(mutation.reason);
    expect(fake.calls).toEqual([]);
    if (intact !== undefined)
      await checkRecovery(file, intact, fake, events[0]?.['runId'], mutation.reason);
  });

  it('a run that did not finish, and sends nothing for it', async () => {
    const { events } = await record(capitals());
    const partial = join(dir, 'partial.txt');
    const kept = events.filter(
      (event) => event.type !== 'RunCompleted' && event.type !== 'CheckCompleted',
    );
    await writeFile(partial, kept.map((event) => `${JSON.stringify(event)}\n`).join(''));
    const fake = server();

    const result = await uploadJsonl([partial], options(fake));

    expect(result.runs).toEqual([]);
    expect(result.skipped).toEqual([
      {
        file: partial,
        reason: `run ${eventOf(events, 'RunStarted').runId} did not finish: it has no RunCompleted event`,
      },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it('does not reserve the id of a run with no RunStarted event', async () => {
    const { events } = await record(animals());
    const headless = join(dir, 'headless.txt');
    const lines = events
      .filter((event) => event.type !== 'RunStarted')
      .map((event) => JSON.stringify(event));
    await writeFile(headless, `${lines.join('\n')}\n`);
    const fake = server();

    const result = await uploadJsonl([headless], options(fake));

    expect(result.skipped).toEqual([
      {
        file: headless,
        reason: `run ${eventOf(events, 'RunStarted').runId} has no RunStarted event`,
      },
    ]);
    expect(fake.calls).toEqual([]);

    const restored = join(dir, 'restored.txt');
    await writeFile(restored, events.map((event) => `${JSON.stringify(event)}\n`).join(''));
    expect(await uploadJsonl([restored, headless], options(fake))).toEqual({
      runs: [{ runId: eventOf(events, 'RunStarted').runId, mlflowRunId: 'run-1' }],
      skipped: result.skipped,
    });
    expect(onlyRun(fake).status).toBe('FINISHED');
  });

  it('only the runs that did not finish, and still sends the others of the same file', async () => {
    const done = await record(animals());
    const unfinished = await record(capitals(), join(dir, 'other'));
    const mixed = join(dir, 'mixed.txt');
    const cut = unfinished.events.filter((event) => event.type !== 'RunCompleted');
    await writeFile(
      mixed,
      [...cut, ...done.events].map((event) => `${JSON.stringify(event)}\n`).join(''),
    );
    await rm(done.file);
    await rm(join(dir, 'other'), { recursive: true });
    const fake = server();

    const result = await uploadJsonl([mixed], options(fake));

    expect(result.runs.map((run) => run.runId)).toEqual([eventOf(done.events, 'RunStarted').runId]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toContain(eventOf(unfinished.events, 'RunStarted').runId);
  });

  it('a file that is cut off in the middle of a line', async () => {
    const { file } = await record(animals());
    const text = await readFile(file, 'utf8');
    const cut = join(dir, 'cut.txt');
    await writeFile(cut, text.slice(0, -20));
    await rm(file);
    const fake = server();

    const result = await uploadJsonl([cut], options(fake));

    const lineCount = text.trimEnd().split('\n').length;
    expect(result.skipped).toEqual([
      {
        file: cut,
        reason: `line ${lineCount}: invalid JSON (the line is cut off, or the file is not JSON Lines)`,
      },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it('a file that has an invalid line inside a finished run, because the run could miss the line', async () => {
    const { file, events } = await record(animals());
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const damaged = join(dir, 'damaged.txt');
    await writeFile(damaged, [...lines.slice(0, 2), 'garbage', ...lines.slice(2)].join('\n'));
    await rm(file);
    const fake = server();

    const result = await uploadJsonl([damaged], options(fake));

    expect(eventOf(events, 'RunCompleted')).toBeDefined();
    expect(result.runs).toEqual([]);
    expect(result.skipped).toEqual([{ file: damaged, reason: 'line 3: invalid JSON' }]);
    expect(fake.calls).toEqual([]);
  });

  it('a file that holds its run twice, as after `cat run.jsonl run.jsonl`', async () => {
    const { file, events } = await record(animals());
    await writeFile(file, (await readFile(file, 'utf8')).repeat(2));
    const fake = server();

    const result = await uploadJsonl([file], options(fake));

    expect(result.runs).toEqual([]);
    expect(result.skipped).toEqual([
      {
        file,
        reason: `line ${events.length + 1}: an event after RunCompleted of run ${eventOf(events, 'RunStarted').runId}`,
      },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it('a file that is not JSON Lines of events', async () => {
    const notJson = join(dir, 'a.jsonl');
    const notEvent = join(dir, 'b.jsonl');
    const noRun = join(dir, 'c.jsonl');
    await writeFile(notJson, 'hello\n');
    await writeFile(notEvent, '{"hello":"world"}\n');
    await writeFile(noRun, '{"type":"RunStarted","schemaVersion":1}\n');
    const fake = server();

    const result = await uploadJsonl([dir], options(fake));

    expect(result.skipped).toEqual([
      {
        file: notJson,
        reason: 'line 1: invalid JSON (the line is cut off, or the file is not JSON Lines)',
      },
      { file: notEvent, reason: 'line 1: not an evalmany event' },
      { file: noRun, reason: 'line 1: no run id' },
    ]);
  });

  it('a file with another schema version', async () => {
    const { events } = await record(animals());
    const future = join(dir, 'future.txt');
    const lines = events.map((event) => JSON.stringify({ ...event, schemaVersion: 2 }));
    await writeFile(future, `${lines.join('\n')}\n`);
    const fake = server();

    const result = await uploadJsonl([future], options(fake));

    expect(result.skipped).toEqual([
      { file: future, reason: 'line 1: schemaVersion 2 is not supported' },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it('an empty file, and a file with blank lines only', async () => {
    const empty = join(dir, 'empty.jsonl');
    const blank = join(dir, 'blank.jsonl');
    await writeFile(empty, '');
    await writeFile(blank, '\n  \n\n');
    const fake = server();

    const result = await uploadJsonl([dir], options(fake));

    expect(result.skipped).toEqual([
      { file: blank, reason: 'the file is empty' },
      { file: empty, reason: 'the file is empty' },
    ]);
  });

  it('a run that an earlier file has sent already, for example a copy', async () => {
    const { file } = await record(animals());
    const copy = join(dir, 'zz-copy.jsonl');
    await writeFile(copy, await readFile(file, 'utf8'));
    const fake = server();

    const result = await uploadJsonl([dir], options(fake));

    expect(result.runs).toHaveLength(1);
    const [skipped] = result.skipped;
    expect(skipped?.file).toBe(copy);
    expect(skipped?.reason).toBe(`run ${result.runs[0]?.runId} is also in ${file}`);
    expect(fake.runs).toHaveLength(1);
  });

  it('nothing at all in a directory that has no .jsonl file', async () => {
    await mkdir(join(dir, 'empty'));
    const fake = server();

    expect(await uploadJsonl([join(dir, 'empty')], options(fake))).toEqual({
      runs: [],
      skipped: [],
    });
    expect(await uploadJsonl([], options(fake))).toEqual({ runs: [], skipped: [] });
    expect(fake.calls).toEqual([]);
  });
});

describe('uploadJsonl rejects', () => {
  it('a path that does not exist', async () => {
    await expect(uploadJsonl([join(dir, 'missing')], options(server()))).rejects.toThrow(/ENOENT/);
  });

  it('wrong options, before it reads a file', async () => {
    const wrong = { host: 'localhost:5000', experimentId: '7' };

    // The path does not exist either: the options come first.
    const rejection = uploadJsonl([join(dir, 'missing')], wrong);

    await expect(rejection).rejects.toThrow(TypeError);
    await expect(rejection).rejects.toThrow(/^uploadJsonl: host must be/);
  });

  it('paths that are no list of non-empty strings', async () => {
    const fake = server();

    await expect(uploadJsonl('results' as unknown as string[], options(fake))).rejects.toThrow(
      /uploadJsonl: paths must be an array of non-empty strings, got "results"/,
    );
    await expect(uploadJsonl([''], options(fake))).rejects.toThrow(
      /paths must be an array of non-empty strings/,
    );
  });

  it('a request that fails, and names the file and the request', async () => {
    const { file } = await record(animals());
    const fake = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) =>
        call.path === '/api/2.0/mlflow/runs/log-batch'
          ? errorReply('INTERNAL_ERROR', 'database is down')
          : undefined,
    });

    const rejection = uploadJsonl([dir], options(fake));

    await expect(rejection).rejects.toThrow(
      `uploadJsonl: ${file}: mlflow: POST /api/2.0/mlflow/runs/log-batch returned 500`,
    );
    await expect(rejection).rejects.toMatchObject({
      cause: { name: 'InfrastructureError', message: expect.stringContaining('database is down') },
    });
    // The run that was started is marked as failed.
    expect(fake.runs.map((run) => run.status)).toEqual(['FAILED']);
  });
});

describe('the public API', () => {
  it('is loadPrompt and mlflowReporter in the root entry, and uploadJsonl in the node entry, and nothing else', () => {
    expect(Object.keys(root).sort()).toEqual(['loadPrompt', 'mlflowReporter']);
    expect(Object.keys(node).sort()).toEqual(['uploadJsonl']);
  });
});
