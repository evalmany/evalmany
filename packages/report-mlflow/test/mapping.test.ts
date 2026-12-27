import { readFileSync } from 'node:fs';
import {
  type RunCompleted,
  type RunStarted,
  SCHEMA_VERSION,
  type Score,
  type TrialCompleted,
} from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  assessmentsOf,
  judgeOf,
  judgeParams,
  RateTally,
  runMetrics,
  runParams,
  runTags,
  safeKey,
} from '../src/mapping.js';

const base = {
  schemaVersion: SCHEMA_VERSION,
  runId: 'run-a',
  time: '2026-01-01T00:00:00.000Z',
} as const;

function started(overrides: Partial<RunStarted> = {}): RunStarted {
  return {
    ...base,
    type: 'RunStarted',
    evalName: 'demo',
    dataset: { id: 'd1', hash: `sha256:${'0'.repeat(64)}`, size: 2 },
    library: { name: '@evalmany/core', version: '1.2.3' },
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    labels: {},
    ...overrides,
  };
}

function completed(summary: Partial<RunCompleted['summary']> = {}): RunCompleted {
  return {
    ...base,
    type: 'RunCompleted',
    summary: {
      cases: { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
      checks: { pass: 0, fail: 0, error: 0, skip: 0 },
      ok: true,
      durationMs: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
      ...summary,
    },
  };
}

function trial(overrides: Partial<TrialCompleted> = {}): TrialCompleted {
  return {
    ...base,
    type: 'TrialCompleted',
    caseId: 'c',
    trial: 1,
    outcome: 'pass',
    scores: [],
    durationMs: 1,
    ...overrides,
  };
}

const score = (overrides: Partial<Score> = {}): Score => ({
  name: 's',
  version: '1',
  value: 1,
  pass: true,
  ...overrides,
});

describe('safeKey', () => {
  it.each([
    ['plain', 'plain'],
    ['with space', 'with space'],
    ['dots.and-dashes_and_underscores', 'dots.and-dashes_and_underscores'],
    ['café', 'caf_'],
    ['日本語 123', '___ 123'],
    // A letter of a new Unicode version is no more a key character than an old one.
    ['a\u1c89b', 'a_b'],
    // One `_` for each code point, not for each UTF-16 unit.
    ['a\u{10400}b', 'a_b'],
    ['a/b', 'a_b'],
    ['a:b', 'a_b'],
    ['c++', 'c__'],
    ['(draft) 100%', '_draft_ 100_'],
    ['emoji 🎉', 'emoji _'],
    ['e\u0301', 'e_'],
    ['', ''],
  ])('turns %j into %j', (text, key) => {
    expect(safeKey(text)).toBe(key);
  });
});

describe('runTags and runParams', () => {
  it('exports a supplied config hash without exporting the config contents', async () => {
    expect(
      await runTags(started({ config: { prompt: 'private' }, configHash: 'sha256:abc' })),
    ).toContainEqual({
      key: 'evalmany.config_hash',
      value: 'sha256:abc',
    });
  });

  it('exports known cached and reasoning tokens and cost from the summary', async () => {
    const metrics = await runMetrics(
      new RateTally(),
      completed({
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          cachedInputTokens: 20,
          reasoningTokens: 3,
          cost: 0.25,
        },
      }),
    );
    expect(Object.fromEntries(metrics.map(({ key, value }) => [key, value]))).toMatchObject({
      'tokens.cached': 20,
      'tokens.reasoning': 3,
      cost: 0.25,
    });
  });

  it('turn each label into a tag, and refuse no label key', async () => {
    const tags = await runTags(started({ labels: { model: 'm', 'ci/job': '7' } }));

    expect(tags.slice(3)).toEqual([
      { key: 'evalmany.label.model', value: 'm' },
      {
        key: 'evalmany.label.ci_job_hdb70b9458b375c161d1ca4e55c0d0a66ef5eb697395f6623f7b3262d2b3eb679',
        value: '7',
      },
    ]);
  });

  it('keeps two labels apart when their keys become the same tag', async () => {
    const labels = { 'a/b': '1', 'a:b': '2' };

    const tags = (await runTags(started({ labels }))).slice(3);

    expect(tags[0]).toEqual({
      key: 'evalmany.label.a_b_hf5effa31772a3689cb116700c569f4b72d765290968f099016a899ab6c1e4ee3',
      value: '1',
    });
    expect(tags[1]?.key).toMatch(/^evalmany\.label\.a_b_h[0-9a-f]{64}$/);
    // The same labels give the same keys in every run.
    expect((await runTags(started({ labels }))).slice(3)).toEqual(tags);
  });

  it('shortens the key of a label with a long name, and keeps two long names apart', async () => {
    const tags = await runTags(
      started({ labels: { [`${'k'.repeat(300)}1`]: 'x', [`${'k'.repeat(300)}2`]: 'y' } }),
    );

    const keys = tags.slice(3).map(({ key }) => key);

    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(250);
  });

  it.each([
    ['all', 'all'],
    ['majority', 'majority'],
    [{ atLeast: 3 }, 'atLeast:3'],
  ] as const)('writes the verdict %j as %s', (verdict, text) => {
    const params = runParams(
      started({ policy: { trials: 5, verdict, earlyStop: false, errorRetries: 2 } }),
    );

    expect(params.find((param) => param.key === 'policy.verdict')?.value).toBe(text);
    expect(params.find((param) => param.key === 'policy.trials')?.value).toBe('5');
    expect(params.find((param) => param.key === 'policy.earlyStop')?.value).toBe('false');
    expect(params.find((param) => param.key === 'policy.errorRetries')?.value).toBe('2');
  });
});

describe('judgeOf', () => {
  it('reads the template, the prompt hash and the model of a judge, and leaves the reply model', () => {
    const data = {
      judge: { model: 'm', replyModel: 'r', template: 't@1', promptHash: 'sha256:x' },
    };

    expect(judgeOf(score({ data }))).toEqual({
      model: 'm',
      template: 't@1',
      promptHash: 'sha256:x',
    });
  });

  it('keeps the fields that are text, and leaves the others', () => {
    expect(
      judgeOf(score({ data: { judge: { model: 'm', template: 7, promptHash: null } } })),
    ).toEqual({
      model: 'm',
    });
  });

  it.each([undefined, null, 'judge', { judge: true }, { judge: [] }, { other: {} }, []])(
    'finds no judge in the data %j',
    (data) => {
      expect(judgeOf(score({ data }))).toBeUndefined();
    },
  );

  it('names each param after the scorer, and makes its name safe for MLflow', async () => {
    const params = await judgeParams(new Map([['tone/v2', { model: 'm', template: 't@1' }]]));

    expect(params).toEqual([
      {
        key: 'judge.tone_v2_h445de51665ae4079b82e3a3b6c00d049924a0d2b8f4ea1bf5f6ee1221554f25a.model',
        value: 'm',
      },
      {
        key: 'judge.tone_v2_h445de51665ae4079b82e3a3b6c00d049924a0d2b8f4ea1bf5f6ee1221554f25a.template',
        value: 't@1',
      },
    ]);
  });

  it('keeps two scorers apart when their names become the same key', async () => {
    const judges = new Map([
      ['helpful/v1', { model: 'm' }],
      ['helpful:v1', { model: 'n' }],
    ]);

    const params = await judgeParams(judges);

    expect(params[0]).toEqual({
      key: 'judge.helpful_v1_h3a95f1e455b005ea4b6436520079b4b29526a48832d91f3d2a7ba1c7b326cacb.model',
      value: 'm',
    });
    expect(new Set(params.map(({ key }) => key)).size).toBe(2);
    expect(await judgeParams(judges)).toEqual(params);
  });

  it('shortens the key of a scorer with a long name, and keeps two long names apart', async () => {
    const judges = new Map([
      [`${'a'.repeat(300)}1`, { model: 'm', promptHash: 'h' }],
      [`${'a'.repeat(300)}2`, { model: 'n', promptHash: 'i' }],
    ]);

    const keys = (await judgeParams(judges)).map(({ key }) => key);

    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(250);
  });
});

describe('runMetrics', () => {
  it('leaves the tokens out when the writer of the events left them out', async () => {
    // The event schema leaves `usage` optional. This is an event from another implementation.
    const noUsage = completed();
    const { usage: _, ...summary } = noUsage.summary;
    const foreign = { ...noUsage, summary } as RunCompleted;

    const keys = (await runMetrics(new RateTally(), foreign)).map(({ key }) => key);

    expect(keys).toContain('cases.pass');
    expect(keys.some((key) => key.startsWith('tokens.'))).toBe(false);
  });

  it('keeps a token count that is there, and leaves the one that is not', async () => {
    const keys = await runMetrics(
      new RateTally(),
      completed({ usage: { inputTokens: 5 } as RunCompleted['summary']['usage'] }),
    );

    expect(keys.find(({ key }) => key === 'tokens.input')?.value).toBe(5);
    expect(keys.some(({ key }) => key === 'tokens.output')).toBe(false);
  });

  it('counts a case that ended in xfail or xpass in no rate', async () => {
    const tally = new RateTally();
    for (const outcome of ['pass', 'xfail', 'xpass', 'skip', 'error'] as const) {
      tally.add({ outcome, passes: 1, failures: 0 }, ['t']);
    }

    const metrics = Object.fromEntries(
      (await runMetrics(tally, completed())).map(({ key, value }) => [key, value]),
    );

    expect(metrics['cases.pass_rate']).toBe(1);
    expect(metrics['trials.pass_rate']).toBe(1);
    expect(metrics['tag.t.cases.pass_rate']).toBe(1);
  });

  it('shortens the metric names of a long case tag, and keeps two long tags apart', async () => {
    const tally = new RateTally();
    for (const suffix of ['1', '2']) {
      tally.add({ outcome: 'pass', passes: 1, failures: 0 }, [`${'t'.repeat(300)}${suffix}`]);
    }
    const keys = (await runMetrics(tally, completed())).map(({ key }) => key);

    const tagKeys = keys.filter((key) => key.startsWith('tag.'));
    expect(tagKeys).toHaveLength(12);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(250);
  });

  it('uses separate metric names for distinct tags and counts a repeated tag once', async () => {
    const { distinct } = JSON.parse(
      readFileSync(
        new URL('../../../spec/fixtures/mlflow-rate-groups.json', import.meta.url),
        'utf8',
      ),
    ) as {
      distinct: {
        tags: {
          name: string;
          repeat?: number;
          prefix: string;
          prefixRepeat?: number;
          hash?: string;
          rate: number;
        }[];
        cases: { outcome: 'pass' | 'fail'; tags: number[] }[];
      };
    };
    const names = distinct.tags.map(({ name, repeat }) => name.repeat(repeat ?? 1));
    const tally = new RateTally();
    for (const { outcome, tags } of distinct.cases)
      tally.add(
        { outcome, passes: Number(outcome === 'pass'), failures: Number(outcome === 'fail') },
        tags.map((index) => names[index] ?? ''),
      );

    const metrics = (await runMetrics(tally, completed())).filter(({ key }) =>
      key.startsWith('tag.'),
    );
    expect(metrics.map(({ key }) => key).every((key) => key.length <= 250)).toBe(true);
    expect(new Set(metrics.map(({ key }) => key)).size).toBe(metrics.length);
    expect(
      Object.fromEntries(
        metrics
          .filter(({ key }) => key.endsWith('.cases.pass_rate'))
          .map(({ key, value }) => [key, value]),
      ),
    ).toEqual(
      Object.fromEntries(
        distinct.tags.map(({ prefix, prefixRepeat, hash, rate }) => [
          `tag.${prefix.repeat(prefixRepeat ?? 1)}${hash === undefined ? '' : `_h${hash}`}.cases.pass_rate`,
          rate,
        ]),
      ),
    );
  });

  it.each([false, true])('reserves skipped tag keys (reversed=%s)', async (reverse) => {
    const fixture: {
      skippedTag: string;
      passingTag: string;
      emittedSegment: string;
      caseRate: number;
      trialRate: number;
    } = JSON.parse(
      readFileSync(
        new URL('../../../spec/fixtures/mlflow-rate-groups.json', import.meta.url),
        'utf8',
      ),
    );
    const { skippedTag, passingTag, emittedSegment, caseRate, trialRate } = fixture;
    const rows = [
      { outcome: 'skip', passes: 0, failures: 0, tags: [skippedTag] },
      { outcome: 'pass', passes: 1, failures: 0, tags: [passingTag] },
    ] as const;
    const tally = new RateTally();
    for (const row of reverse ? [...rows].reverse() : rows) tally.add(row, row.tags);
    const prefix = `tag.${emittedSegment}.`;
    const grouped = (await runMetrics(tally, completed())).filter(({ key }) =>
      key.startsWith('tag.'),
    );
    expect(grouped.map(({ key }) => key)).toEqual(
      ['cases', 'trials'].flatMap((kind) =>
        ['', '.low', '.high'].map((part) => `${prefix}${kind}.pass_rate${part}`),
      ),
    );
    expect(
      grouped.filter(({ key }) => key.endsWith('.pass_rate')).map(({ value }) => value),
    ).toEqual([caseRate, trialRate]);
  });
});

describe('assessmentsOf', () => {
  const run = { mlflowRunId: 'm1', source: '@evalmany/core@1.2.3' };

  it('cuts a stack trace at 1000 characters, as MLflow does', () => {
    const error = {
      name: 'Error',
      message: 'boom',
      stack: `Error: boom\n${'at x\n'.repeat(1000)}`,
    };

    const [assessment] = assessmentsOf(trial({ outcome: 'error', error }), 'tr-1', run);

    const { feedback } = assessment?.body.assessment ?? {};
    expect(feedback).toMatchObject({
      value: null,
      error: { error_code: 'Error', error_message: 'boom' },
    });
    expect(JSON.stringify(feedback)).toContain('Error: boom');
    expect(feedback).toEqual({
      value: null,
      error: expect.objectContaining({ stack_trace: expect.stringMatching(/^[\s\S]{1000}$/) }),
    });
  });

  it.each([
    ['splits the cut', 'x'.repeat(999), 'x'.repeat(999)],
    ['ends at the cut', 'x'.repeat(998), `${'x'.repeat(998)}😀`],
  ])('never cuts a pair of surrogates in two, when an emoji %s', (_name, before, expected) => {
    const error = { name: 'Error', message: 'boom', stack: `${before}😀${'y'.repeat(10)}` };

    const [assessment] = assessmentsOf(trial({ outcome: 'error', error }), 'tr-1', run);

    const { feedback } = assessment?.body.assessment ?? {};
    expect(feedback).toEqual({
      value: null,
      error: expect.objectContaining({ stack_trace: expected }),
    });
    expect(expected.isWellFormed()).toBe(true);
  });

  it('leaves the stack out when the error has none', () => {
    const error = { name: 'TimeoutError', message: 'trial timed out after 5 ms' };

    const [assessment] = assessmentsOf(trial({ outcome: 'error', error }), 'tr-1', run);

    const { feedback } = assessment?.body.assessment ?? {};
    expect(feedback).toEqual({
      value: null,
      error: { error_code: 'TimeoutError', error_message: 'trial timed out after 5 ms' },
    });
  });

  it('still reports a trial in error when another writer left its error out', () => {
    const [assessment] = assessmentsOf(trial({ outcome: 'error' }), 'tr-1', run);

    const { feedback } = assessment?.body.assessment ?? {};
    expect(feedback).toEqual({
      value: null,
      error: { error_code: 'Error', error_message: 'the trial ended in error' },
    });
  });

  it('makes none for a trial that has no score', () => {
    expect(assessmentsOf(trial({ outcome: 'pass', scores: [] }), 'tr-1', run)).toEqual([]);
  });

  it('keeps the trace id of the trial, for the path of the request', () => {
    const [assessment] = assessmentsOf(trial({ scores: [score()] }), 'tr/with slash', run);

    expect(assessment?.traceId).toBe('tr/with slash');
    const { trace_id } = assessment?.body.assessment ?? {};
    expect(trace_id).toBe('tr/with slash');
  });
});

it('keeps each label and judge key stable when observations reverse or a sibling is absent', async () => {
  const rows = JSON.parse(
    readFileSync(
      new URL('../../../spec/fixtures/mlflow-dimension-keys.json', import.meta.url),
      'utf8',
    ),
  ) as { name: string; label: string; judge: string }[];
  for (const observed of [rows, [...rows].reverse(), ...rows.map((row) => [row])]) {
    const tags = await runTags(
      started({ labels: Object.fromEntries(observed.map(({ name }) => [name, name])) }),
    );
    const params = await judgeParams(new Map(observed.map(({ name }) => [name, { model: name }])));
    for (const row of observed) {
      expect(tags.find(({ value }) => value === row.name)?.key).toBe(`evalmany.label.${row.label}`);
      expect(params.find(({ value }) => value === row.name)?.key).toBe(`judge.${row.judge}.model`);
    }
  }
});
