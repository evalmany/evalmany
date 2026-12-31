import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runEval, type Scorer } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { describe, expect, it, vi } from 'vitest';
import { type History, readHistory, readTrials } from '../src/index.js';
import * as decoder from '../src/read/decode.js';
import {
  BASE_JUDGE,
  type BudgetedIds,
  NO_JUDGE,
  promptHash,
  type Scenario,
  type Sides,
  writeBudgeted,
  writeScenario,
} from './compare-history.js';
import { runOf, useFixtures } from './helpers.js';
import { COMPLETED_SUMMARY } from './history.js';

let dir: string;
let scenario: Scenario;
let base: History;
let head: History;
let budgeted: Sides & { ids: BudgetedIds };
let budgetedBase: History;
let budgetedHead: History;

useFixtures('evalmany-read-history-', async (made) => {
  dir = made;
  scenario = await writeScenario(dir);
  base = await readHistory([scenario.base]);
  head = await readHistory([scenario.head]);
  budgeted = await writeBudgeted(join(dir, 'budgeted'));
  budgetedBase = await readHistory([budgeted.base]);
  budgetedHead = await readHistory([budgeted.head]);
});

/** Writes a run that has no case, with the given `summary` in its `RunCompleted` event. */
async function writeRun(file: string, runId: string, summary: unknown): Promise<void> {
  const event = { schemaVersion: 1, runId, time: '2026-10-01T00:00:00.000Z' };
  const lines = [
    {
      ...event,
      type: 'RunStarted',
      evalName: 'e',
      dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 0 },
      library: { name: '@evalmany/core', version: '0.0.0' },
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
      labels: {},
    },
    { ...event, type: 'RunCompleted', summary },
  ];
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}

describe('readHistory', () => {
  it('reads the tags of each case from CaseStarted', () => {
    const classify = runOf(base, scenario.ids.classifyBase);
    expect(classify.cases.map(({ caseId, tags }) => [caseId, tags])).toEqual([
      ['a', ['billing']],
      ['b', ['billing', 'regression']],
      ['c', ['billing', 'refund']],
      ['d', ['refund']],
      ['e', ['general']],
      ['f', ['general']],
    ]);
    expect(runOf(base, scenario.ids.stableBase).cases.map((c) => c.tags)).toEqual([[], [], [], []]);
  });

  it('reads the versions of each scorer, and the judge fields of its scores', () => {
    expect(runOf(base, scenario.ids.classifyBase).scorers).toEqual([
      { name: 'exact', versions: ['1'], judge: NO_JUDGE },
      {
        name: 'tone',
        versions: ['classifier@1'],
        judge: {
          template: ['classifier@1'],
          model: ['fake:judge-a'],
          promptHash: [promptHash(BASE_JUDGE.rubric)],
          // The judge of this scenario records no source: a history from before the field.
          promptSource: ['built-in'],
          replyModel: ['fake:judge-a-0813'],
        },
      },
    ]);
  });

  it('reads the hash of the input of each case; a case that did not start has none', () => {
    // The hash of the canonical JSON of the input, which `record` sets to the id of the case.
    const hashOf = (input: string) =>
      `sha256:${createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex')}`;
    expect(runOf(base, scenario.ids.classifyBase).cases.map((c) => c.inputHash)).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(hashOf),
    );
    // The token budget stopped the head run of `budgeted` after its first case: the five cases
    // that it skipped never started.
    const stopped = runOf(budgetedHead, budgeted.ids.head);
    expect(stopped.cases.map(({ outcome, inputHash }) => [outcome, inputHash])).toEqual([
      ['pass', hashOf('a')],
      ...Array.from({ length: 5 }, () => ['skip', undefined]),
    ]);
  });

  it('skips a CaseCompleted event with an invalid inputHash, with a warning', async () => {
    const file = join(dir, 'invalid-input-hash.jsonl');
    const event = { schemaVersion: 1, runId: 'r3', time: '2026-10-01T00:00:00.000Z' };
    const completed = (caseId: string, inputHash: unknown) => ({
      ...event,
      type: 'CaseCompleted',
      caseId,
      outcome: 'pass',
      passes: 1,
      failures: 0,
      errors: 0,
      inputHash,
    });
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 3 },
        library: { name: '@evalmany/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      completed('number', 5),
      completed('empty', ''),
      completed('good', 'sha256:abc'),
      { ...event, type: 'RunCompleted', summary: { ...COMPLETED_SUMMARY, cases: { pass: 3 } } },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([
      `${file}: line 2: CaseCompleted: invalid inputHash; skipped`,
      `${file}: line 3: CaseCompleted: invalid inputHash; skipped`,
    ]);
    expect(runs[0]?.cases).toEqual([
      {
        caseId: 'good',
        outcome: 'pass',
        passes: 1,
        failures: 0,
        errors: 0,
        tags: [],
        inputHash: 'sha256:abc',
      },
    ]);
  });

  it('ignores non-judge score data and retains tags of cases that skip before starting', async () => {
    const scorer = (name: string, data: unknown): Scorer<string, string, unknown> => ({
      name,
      version: '1',
      score: () => ({ value: 1, pass: true, data }),
    });
    const odd = join(dir, 'odd');
    await runEval(
      {
        name: 'odd',
        dataset: {
          id: 'odd',
          cases: [
            { id: 'tagged', input: 'x', tags: ['t1', 't2'] },
            { id: 'skipped', input: 'x', tags: ['t3'], skip: 'not now' },
          ],
        },
        scorers: [
          scorer('plain', 'a string'),
          scorer('numbers', { judge: { template: 5, model: 'm', promptHash: null } }),
          scorer('text', { judge: 'x' }),
          scorer('none', undefined),
        ],
        task: async (input: string) => input,
      },
      { reporters: [jsonlFile({ dir: odd })] },
    );
    const [run] = (await readHistory([odd])).runs;
    expect(run?.cases.map((c) => [c.caseId, c.outcome, c.tags])).toEqual([
      ['tagged', 'pass', ['t1', 't2']],
      ['skipped', 'skip', ['t3']],
    ]);
    expect(run?.scorers).toEqual([
      { name: 'none', versions: ['1'], judge: NO_JUDGE },
      { name: 'numbers', versions: ['1'], judge: { ...NO_JUDGE, model: ['m'] } },
      { name: 'plain', versions: ['1'], judge: NO_JUDGE },
      { name: 'text', versions: ['1'], judge: NO_JUDGE },
    ]);
  });

  it('skips a CaseStarted event without valid tags, with a warning, and keeps the case', async () => {
    const file = join(dir, 'invalid-tags.jsonl');
    const event = { schemaVersion: 1, runId: 'r1', time: '2026-10-01T00:00:00.000Z' };
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 1 },
        library: { name: '@evalmany/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      { ...event, type: 'CaseStarted', caseId: 'a', tags: 'billing' },
      {
        ...event,
        type: 'CaseCompleted',
        caseId: 'a',
        outcome: 'pass',
        passes: 1,
        failures: 0,
        errors: 0,
      },
      { ...event, type: 'RunCompleted', summary: { ...COMPLETED_SUMMARY, cases: { pass: 1 } } },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([`${file}: line 2: CaseStarted: invalid tags; skipped`]);
    expect(runs[0]?.cases).toEqual([
      { caseId: 'a', outcome: 'pass', passes: 1, failures: 0, errors: 0, tags: [] },
    ]);
  });

  it('skips a run whose RunStarted event has invalid fields, and says why', async () => {
    const file = join(dir, 'invalid-start.jsonl');
    const event = { schemaVersion: 1, runId: 'r2', time: '2026-10-01T00:00:00.000Z' };
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: -1 },
        library: { name: '@evalmany/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(runs).toEqual([]);
    expect(warnings).toEqual([
      `${file}: line 1: RunStarted: invalid dataset.size; skipped`,
      `${file}: run r2 has no RunStarted event; skipped`,
    ]);
  });

  it('reads ok and stoppedBy from RunCompleted; a run that did not complete has neither', () => {
    // The token budget stopped the head run of `budgeted` after its first case.
    const stopped = runOf(budgetedHead, budgeted.ids.head);
    expect(stopped).toMatchObject({ completed: true, ok: false, stoppedBy: 'tokenBudget' });
    expect(stopped.outcomes).toMatchObject({ pass: 1, skip: 5 });
    const full = runOf(budgetedBase, budgeted.ids.base);
    expect(full).toMatchObject({ completed: true, ok: true });
    expect(full).not.toHaveProperty('stoppedBy');
    // A run that failed a case is complete, but not ok.
    expect(runOf(base, scenario.ids.classifyBase)).toMatchObject({ completed: true, ok: false });
    const cutOff = runOf(head, scenario.ids.classifyCutOff);
    expect(cutOff).toMatchObject({ completed: false, ok: null });
    expect(cutOff).not.toHaveProperty('stoppedBy');
  });

  it('reads any stoppedBy reason, and skips a RunCompleted event without a valid summary', async () => {
    for (const reason of ['signal', 'error', 'quota']) {
      const file = join(dir, `stopped-${reason}.jsonl`);
      await writeRun(file, `r-${reason}`, { ...COMPLETED_SUMMARY, ok: false, stoppedBy: reason });
      // A reason a newer writer adds ('quota') is read, not rejected.
      expect((await readHistory([file])).runs[0]).toMatchObject({
        completed: true,
        ok: false,
        stoppedBy: reason,
      });
    }

    const invalid = [
      ['no-ok', {}, 'invalid summary.ok'],
      ['ok-text', { ...COMPLETED_SUMMARY, ok: 'yes' }, 'invalid summary.ok'],
      ['stopped-by', { ...COMPLETED_SUMMARY, stoppedBy: '' }, 'invalid summary.stoppedBy'],
      ['summary-text', 'done', 'invalid summary: not an object'],
    ] as const;
    for (const [name, summary, problem] of invalid) {
      const file = join(dir, `${name}.jsonl`);
      await writeRun(file, `bad-${name}`, summary);
      const { runs, warnings } = await readHistory([file]);
      // The reader leaves the event out, so the run did not complete.
      expect(warnings).toEqual([`${file}: line 2: RunCompleted: ${problem}; skipped`]);
      expect(runs[0]).toMatchObject({ completed: false, ok: null });
    }
  });

  it('ignores a log of a trial number above 2^53 - 1, with a warning, and keeps the other logs', async () => {
    const file = join(dir, 'unsafe-trial-logs.jsonl');
    const event = { schemaVersion: 1, runId: 'r5', time: '2026-10-01T00:00:00.000Z' };
    const trial = (number: number) => [
      { ...event, type: 'TrialStarted', caseId: 'a', trial: number },
      {
        ...event,
        type: 'AttachmentAdded',
        caseId: 'a',
        trial: number,
        name: 'evalmany.log.v1',
        value: { sequence: 1, offsetMs: 0, message: 'hello' },
      },
    ];
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 1 },
        library: { name: '@evalmany/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      ...trial(Number.MAX_SAFE_INTEGER),
      ...trial(Number.MAX_SAFE_INTEGER + 1),
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs } = await readHistory([file]);
    const warnings: string[] = [];
    const trials = await readTrials(runs, (warning) => warnings.push(warning));
    expect(warnings).toEqual([
      `${file}: run r5: 1 malformed or over-limit evalmany.log.v1 attachment(s); skipped`,
    ]);
    const records = trials.get('r5')?.get('a') ?? [];
    expect(records.map((record) => [record.trial, record.logs?.length])).toEqual([
      [Number.MAX_SAFE_INTEGER, 1],
    ]);
  });

  it('decodes each candidate once in each pass, even when the reader later drops it', async () => {
    const fixture = new URL(
      '../../../spec/fixtures/cli/replay-reports/optional-spans.jsonl',
      import.meta.url,
    );
    const events = (await readFile(fixture, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const trial = events.find((event) => event['type'] === 'TrialCompleted');
    const other = events.map((event) => ({ ...event, runId: 'unselected' }));
    const first = join(dir, 'projected-a.jsonl');
    const copy = join(dir, 'projected-b.jsonl');
    await writeFile(
      first,
      [...events, { ...trial, trial: 2 }, ...other]
        .map((event) => JSON.stringify(event))
        .join('\n'),
    );
    await writeFile(copy, events.map((event) => JSON.stringify(event)).join('\n'));
    const decode = vi.spyOn(decoder, 'decodeEvent');
    try {
      const history = await readHistory([first, copy]);
      expect(decode).toHaveBeenCalledTimes(3 * events.length + 1);
      expect(history.runs.map(({ runId }) => runId)).toEqual(['recorded', 'unselected']);
      expect(history.warnings.join('\n')).toContain('an event after RunCompleted');
      expect(history.warnings.join('\n')).toContain('spans omitted');
      expect(history.warnings.join('\n')).toContain('is also in');

      decode.mockClear();
      const trials = await readTrials([
        { file: first, runId: 'recorded' },
        { file: copy, runId: 'recorded' },
      ]);
      expect(decode).toHaveBeenCalledTimes(2 * events.length + 1);
      expect([...trials.keys()]).toEqual(['recorded']);
      expect(trials.get('recorded')?.get('A')).toEqual([{ trial: 1, outcome: 'fail', scores: [] }]);
    } finally {
      decode.mockRestore();
    }
  });
});
