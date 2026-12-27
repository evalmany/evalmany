import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type EvalCase, type EvalDefinition, runEval, type Scorer } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type History,
  readHistory,
  readTrials,
  renderReport,
  summarizeHistory,
  type TrialRecord,
  type TrialRecordsByRun,
} from '../src/index.js';
import { summaryRuns } from '../src/model/summary.js';
import { decodeRunAttachment } from '../src/read/decode.js';
import type { CaseRecord } from '../src/read/types.js';
import { caseList } from '../src/render/run-cases.js';
import { withClock } from './compare-history.js';
import { FIXTURE_LIMIT_MS, useFixtures, visibleText } from './helpers.js';
import { COMPLETED_SUMMARY, recordCutOff } from './history.js';

const TONE_HASH = `sha256:${'ab'.repeat(32)}`;

const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) => ({
    value: output === evalCase.expected ? 1 : 0,
    pass: output === evalCase.expected,
    reason: `expected ${evalCase.expected}, got ${output}`,
  }),
};

/** A scorer that records a judge, as `@evalmany/judge` does. */
const tone: Scorer<string, string, string> = {
  name: 'tone',
  version: '1',
  score: () => ({
    value: 1,
    pass: true,
    reason: 'polite & <i>clear</i>',
    data: { judge: { template: 'rubric@1', model: 'openai:gpt-5.2', promptHash: TONE_HASH } },
  }),
};

/** One case for each way that a case ends. The input of a case says what its task does. */
const CASES: EvalCase<string, string>[] = [
  { id: 'pass', input: 'pass', expected: 'right', tags: ['billing'] },
  { id: 'fail', input: 'fail', expected: 'right' },
  { id: 'flaky', input: 'flaky', expected: 'right', tags: ['billing', 'regression'] },
  { id: 'threw', input: 'threw', expected: 'right' },
  { id: 'error', input: 'error', expected: 'right' },
  { id: 'skip', input: 'skip', expected: 'right', skip: 'not now' },
  { id: 'xfail', input: 'xfail', expected: 'right', xfail: 'known bug' },
  { id: 'xpass', input: 'xpass', expected: 'right', xfail: 'known bug' },
];

const EVERY_OUTCOME: EvalDefinition<string, string, string> = {
  name: 'triage',
  dataset: { id: 'every-outcome', cases: CASES },
  scorers: [exact, tone],
  trials: 2,
  verdict: 'all',
  earlyStop: false,
  async task(input, ctx) {
    // An error that a task throws about a failed request is an `error`; any other error is a `fail`.
    if (input === 'error') throw Object.assign(new Error('HTTP 503'), { status: 503 });
    if (input === 'threw') throw new TypeError('bad <b>input</b>');
    if (input === 'flaky') return ctx.trial === 1 ? 'right' : 'wrong';
    return input === 'fail' || input === 'xfail' ? 'wrong' : 'right';
  },
};

/** Runs an eval at the given time, and writes its file to the directory. */
function writeRun(
  directory: string,
  time: string,
  { definition = EVERY_OUTCOME, labels = { model: 'model-x', prompt: 'p@1' } } = {},
): Promise<string> {
  return withClock(async () => {
    vi.setSystemTime(new Date(time));
    const result = await runEval(definition, {
      reporters: [jsonlFile({ dir: directory })],
      labels,
    });
    return result.runId;
  });
}

/** The ids of the run pages of a report, in the order of the page. */
function pageIds(page: string): string[] {
  return [...page.matchAll(/<section class="run-page" id="([^"]*)">/g)].map(([, id]) => id ?? '');
}

/** The markup of one run page. */
function pageOf(page: string, id: string): string {
  const start = page.indexOf(`<section class="run-page" id="${id}">`);
  if (start < 0) throw new Error(`the report has no page ${id}`);
  return page.slice(start, page.indexOf('</section>', start));
}

let dir: string;
let older: string;
let newer: string;
let history: History;

useFixtures('evalmany-pages-', async (made) => {
  dir = made;
  older = await writeRun(dir, '2026-10-01T10:00:00.000Z');
  newer = await writeRun(dir, '2026-10-02T10:00:00.000Z');
  history = await readHistory([dir]);
});

const summary = (options = {}) => summarizeHistory(history.runs, { by: ['model'], ...options });
it('bounds recorded input and output in the HTML report', () => {
  const original = history.runs[0];
  if (!original) throw new Error('missing run');
  const firstCase = original.cases[0];
  if (!firstCase) throw new Error('missing case');
  const cases = Array.from({ length: 32 }, (_, index) => ({
    ...firstCase,
    caseId: `large-${index}`,
  }));
  const run = { ...original, cases };
  const trials: TrialRecordsByRun = new Map([
    [
      run.runId,
      new Map(
        cases.map(({ caseId }) => [
          caseId,
          [
            {
              trial: 1,
              outcome: 'pass' as const,
              scores: [],
              run: { input: 'i'.repeat(400_000), output: 'o'.repeat(400_000) },
            },
          ],
        ]),
      ),
    ],
  ]);
  const page = renderReport(summarizeHistory([run]), 'html', trials);
  expect(new TextEncoder().encode(page).byteLength).toBeLessThanOrEqual(10 * 1024 * 1024);
  expect(page).toContain('<article class="case" id="run-0-case-0">');
  expect(page).toContain('<h4><code>large-0</code>');
  expect(page).toContain('<dt>Input</dt><dd class="io"><details class="clip">');
  expect(page).toContain('<dt>Output</dt><dd class="io"><details class="clip">');
  expect(page).toContain('i'.repeat(300));
  expect(page).toContain('o'.repeat(300));
  expect(page).toContain('see source JSONL');
  expect(page).toContain('</html>');
});

it('replaces an oversized HTML summary with a bounded notice', () => {
  const original = history.runs[0];
  if (!original) throw new Error('missing run');
  const run = { ...original, evalName: 'e'.repeat(6_000_000) };
  const page = renderReport(summarizeHistory([run]), 'html');
  expect(new TextEncoder().encode(page).byteLength).toBeLessThanOrEqual(10 * 1024 * 1024);
  expect(page).toContain('Report exceeds 10 MiB');
  expect(page).toContain('source JSONL');
});

it('stops formatting HTML cases when the page must be omitted', () => {
  const original = history.runs[0];
  const firstCase = original?.cases[0];
  if (!(original && firstCase)) throw new Error('missing case');
  let formatted = 0;
  const reason = 'x'.repeat(4000);
  const cases = Array.from({ length: 4000 }, (_, index) => ({
    ...firstCase,
    caseId: `case-${index}`,
    get reason() {
      formatted++;
      return reason;
    },
  }));
  const run = { ...original, cases };
  const trials: TrialRecordsByRun = new Map([[run.runId, new Map()]]);
  const model = summarizeHistory([run]);
  formatted = 0;
  const page = renderReport(model, 'html', trials);
  expect(page).toContain('Report exceeds 10 MiB');
  expect(formatted).toBeLessThan(6000);
});

it('does not construct omitted HTML summary rows', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('../../../spec/fixtures/cli/large-render.json', import.meta.url), 'utf8'),
  ) as { htmlSeriesRows: number; htmlSeriesNameChars: number };
  const model = summary();
  const evaluation = model.evals[0];
  const template = evaluation?.series[0];
  const original = template?.runs[0];
  if (!(evaluation && template && original)) throw new Error('missing series');
  let built = 0;
  const run = {
    ...original,
    get meanTrialMs() {
      built++;
      return original.meanTrialMs;
    },
  };
  const name = 's'.repeat(fixture.htmlSeriesNameChars);
  evaluation.series = Array.from({ length: fixture.htmlSeriesRows }, (_, index) => ({
    ...template,
    name: `${name}${index}`,
    runs: [run],
  }));
  const page = renderReport(model, 'html');
  expect(page).toContain('Report exceeds 10 MiB');
  expect(built).toBeLessThan(fixture.htmlSeriesRows / 2);
});

describe('readTrials', () => {
  it('reads each trial of a case: outcome, scores with reasons and judge, and the call of the task', async () => {
    const trials = await readTrials(summaryRuns(summary()));

    const flaky = trials.get(newer)?.get('flaky');
    const score = (value: 0 | 1, got: string) => ({
      name: 'exact',
      version: '1',
      value,
      pass: value === 1,
      reason: `expected right, got ${got}`,
      judge: {},
    });
    const judged = {
      name: 'tone',
      version: '1',
      value: 1,
      pass: true,
      reason: 'polite & <i>clear</i>',
      judge: {
        template: 'rubric@1',
        model: 'openai:gpt-5.2',
        promptHash: TONE_HASH,
        promptSource: 'built-in',
      },
    };
    expect(flaky).toEqual([
      {
        trial: 1,
        outcome: 'pass',
        scores: [score(1, 'right'), judged],
        run: { input: 'flaky', output: 'right' },
      },
      {
        trial: 2,
        outcome: 'fail',
        scores: [score(0, 'wrong'), judged],
        run: { input: 'flaky', output: 'wrong' },
      },
    ]);
    expect(trials.get(newer)?.get('pass')).toHaveLength(2);
    expect(trials.get(older)?.get('pass')).toHaveLength(2);
  });

  it('keeps the error of a trial, and no output when the task threw', async () => {
    const trials = (await readTrials(summaryRuns(summary()))).get(newer);

    // A failure that the task threw: no score ran, and the trial has the error and the input only.
    expect(trials?.get('threw')).toStrictEqual([
      {
        trial: 1,
        outcome: 'fail',
        scores: [],
        error: 'TypeError: bad <b>input</b>',
        run: { input: 'threw' },
      },
      {
        trial: 2,
        outcome: 'fail',
        scores: [],
        error: 'TypeError: bad <b>input</b>',
        run: { input: 'threw' },
      },
    ]);
    // An error about a failed request ends the case after its first trial.
    expect(trials?.get('error')).toStrictEqual([
      {
        trial: 1,
        outcome: 'error',
        scores: [],
        error: 'Error: HTTP 503',
        run: { input: 'error' },
      },
    ]);
  });

  it('has no trial for a case that did not run', async () => {
    const trials = (await readTrials(summaryRuns(summary()))).get(newer);

    expect(trials?.has('skip')).toBe(false);
    expect([...(trials?.keys() ?? [])].sort()).toEqual([
      'error',
      'fail',
      'flaky',
      'pass',
      'threw',
      'xfail',
      'xpass',
    ]);
  });

  it('reads the runs in the window only', async () => {
    const all = await readTrials(summaryRuns(summary()));
    expect([...all.keys()].sort()).toEqual([newer, older].sort());

    const latest = await readTrials(summaryRuns(summary({ last: 1 })));
    expect([...latest.keys()]).toEqual([newer]);
  });

  it('reads nothing for a summary without runs', async () => {
    expect((await readTrials(summaryRuns(summarizeHistory([])))).size).toBe(0);
  });

  it('leaves out the call of a trial whose attachment is missing or not valid', async () => {
    const odd = join(dir, 'odd');
    await mkdir(odd);
    const file = join(dir, (await readdir(dir)).find((name) => name.includes(newer)) ?? '');
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const attachments = (caseId: string) =>
      lines.filter(
        (line) =>
          line.includes('"type":"AttachmentAdded"') && line.includes(`"caseId":"${caseId}"`),
      );
    const [firstFlaky, secondFlaky] = attachments('flaky');
    const edited = lines
      .filter((line) => line !== firstFlaky)
      .map((line) =>
        // The second attachment of `flaky` has a value that is not an object.
        line === secondFlaky ? line.replace(/"value":\{[^}]*\}/, '"value":"oops"') : line,
      );
    await writeFile(join(odd, `triage.${newer}.jsonl`), `${edited.join('\n')}\n`);

    const read = await readHistory([odd]);
    const trials = (
      await readTrials(summaryRuns(summarizeHistory(read.runs, { by: ['model'] })))
    ).get(newer);

    expect(read.warnings).toEqual([]);
    const flaky = trials?.get('flaky') ?? [];
    expect(flaky.map(({ trial, outcome }) => [trial, outcome])).toEqual([
      [1, 'pass'],
      [2, 'fail'],
    ]);
    expect(flaky.some((trial) => Object.hasOwn(trial, 'run'))).toBe(false);
    expect(trials?.get('pass')?.every((trial) => trial.run !== undefined)).toBe(true);
  });

  it('skips the trial events that readHistory skips, with the same checks', async () => {
    const broken = join(dir, 'broken-trials');
    await mkdir(broken);
    const file = join(dir, (await readdir(dir)).find((name) => name.includes(older)) ?? '');
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const at = lines.findIndex(
      (line) =>
        line.includes('"type":"TrialCompleted"') &&
        line.includes('"caseId":"pass"') &&
        line.includes('"trial":1'),
    );
    const damaged = lines.map((line, index) =>
      index === at ? line.replace('"outcome":"pass"', '"outcome":"maybe"') : line,
    );
    await writeFile(join(broken, `triage.${older}.jsonl`), `${damaged.join('\n')}\n`);

    const read = await readHistory([broken]);
    const trials = await readTrials(summaryRuns(summarizeHistory(read.runs, { by: ['model'] })));

    expect(read.warnings).toHaveLength(1);
    expect(read.warnings[0]).toContain(`line ${at + 1}: TrialCompleted: invalid outcome; skipped`);
    expect(trials.get(older)?.get('pass')).toHaveLength(1);
  });
});

describe('decodeRunAttachment', () => {
  const event = (value: unknown, fields = {}) => ({
    schemaVersion: 1 as const,
    runId: 'r',
    time: '2026-10-01T00:00:00.000Z',
    type: 'AttachmentAdded' as const,
    caseId: 'a',
    trial: 2,
    name: 'run',
    value,
    ...fields,
  });

  it('reads the input, and the output when the task returned', () => {
    expect(decodeRunAttachment(event({ input: 'x', output: 'y' }))).toStrictEqual({
      caseId: 'a',
      trial: 2,
      input: 'x',
      output: 'y',
    });
    // A null input and a null output are values. Only a task that threw has no output.
    expect(decodeRunAttachment(event({ input: null, output: null }))).toStrictEqual({
      caseId: 'a',
      trial: 2,
      input: null,
      output: null,
    });
    expect(decodeRunAttachment(event({ input: { text: 'hi' } }))).toStrictEqual({
      caseId: 'a',
      trial: 2,
      input: { text: 'hi' },
    });
  });

  it.each([
    ['a value that is not an object', event('oops')],
    ['an array', event([])],
    ['no value', event(undefined)],
    ['no input', event({ output: 'y' })],
    ['no case id', event({ input: 'x' }, { caseId: undefined })],
    ['a trial that is not a positive integer', event({ input: 'x' }, { trial: 0 })],
    ['a trial that is not a number', event({ input: 'x' }, { trial: '2' })],
  ] as const)('leaves out an attachment with %s', (_why, attachment) => {
    expect(decodeRunAttachment(attachment)).toBeUndefined();
  });
});

describe('readHistory: the fields of a trial', () => {
  const base = { schemaVersion: 1, runId: 'r1', time: '2026-10-01T00:00:00.000Z' };
  const score = { name: 'exact', version: '1', value: 1, pass: true };

  let written = 0;
  /** The lines of a run that has one trial event: the trial with the changes. */
  const lines = (change: Record<string, unknown>) =>
    [
      {
        ...base,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 1 },
        library: { name: '@evalmany/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      {
        ...base,
        type: 'TrialCompleted',
        caseId: 'a',
        trial: 1,
        outcome: 'pass',
        scores: [score],
        durationMs: 1,
        ...change,
      },
      { ...base, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');

  async function readWith(change: Record<string, unknown>) {
    const folder = join(dir, 'fields');
    await mkdir(folder, { recursive: true });
    const file = join(folder, `trial-${written++}.jsonl`);
    await writeFile(file, lines(change));
    return { file, ...(await readHistory([file])) };
  }

  it('reads the optional fields of a score and a trial', async () => {
    const { runs, warnings } = await readWith({
      scores: [{ ...score, reason: 'ok' }],
      error: { name: 'TypeError', message: 'bad', cause: { name: 'Error', message: 'inner' } },
    });

    expect(warnings).toEqual([]);
    expect(runs[0]?.trials).toBe(1);
  });

  it.each([
    ['a trial number of 0', { trial: 0 }, 'invalid trial'],
    ['a trial number that is text', { trial: '1' }, 'invalid trial'],
    ['an outcome that a trial cannot have', { outcome: 'skip' }, 'invalid outcome'],
    ['a case id that is not text', { caseId: 5 }, 'invalid caseId'],
    [
      'a score without pass',
      { scores: [{ name: 'x', version: '1', value: 1 }] },
      'invalid score pass',
    ],
    [
      'a score reason that is not text',
      { scores: [{ ...score, reason: 5 }] },
      'invalid score reason',
    ],
    ['an error that is not an object', { error: 'boom' }, 'invalid error: not an object'],
    ['an error without a name', { error: { message: 'm' } }, 'invalid error.name'],
    ['an error without a message', { error: { name: 'E' } }, 'invalid error.message'],
  ])('skips a TrialCompleted event with %s, with a warning', async (_why, change, reason) => {
    const { file, runs, warnings } = await readWith(change);

    expect(warnings).toEqual([`${file}: line 2: TrialCompleted: ${reason}; skipped`]);
    // The run stays, without the trial.
    expect(runs[0]?.trials).toBe(0);
  });
});

describe('the pages of the HTML report', () => {
  let trials: TrialRecordsByRun;
  let page: string;

  beforeAll(async () => {
    trials = await readTrials(summaryRuns(summary()));
    page = renderReport(summary(), 'html', trials);
  }, FIXTURE_LIMIT_MS);

  it('gives each run a page, and links the start time of each run to its page', () => {
    expect(pageIds(page)).toEqual(['run-0', 'run-1']);
    const linked = new Set([...page.matchAll(/href="#(run-\d+)"/g)].map(([, id]) => id));
    expect([...linked].sort()).toEqual(['run-0', 'run-1']);
    // Every link of the page leads to an element of the page.
    for (const [, id] of page.matchAll(/href="#([^"]*)"/g)) {
      expect(page).toContain(`id="${id}"`);
    }
    // The oldest run is first, and its page says when it started.
    expect(visibleText(pageOf(page, 'run-0'))).toContain('Started 2026-10-01 10:00 UTC');
    expect(visibleText(pageOf(page, 'run-1'))).toContain('Started 2026-10-02 10:00 UTC');
    expect(pageOf(page, 'run-1')).toContain(newer);
  });

  it('lists every case of a run with its outcome, tags and reason, whatever the outcome', () => {
    const text = visibleText(pageOf(page, 'run-1'));

    for (const [id, outcome] of [
      ['pass', 'pass (2/2)'],
      ['fail', 'fail (0/2)'],
      ['flaky', 'fail (1/2)'],
      ['threw', 'fail (0/2)'],
      ['error', 'error (0/0, 1 error)'],
      ['skip', 'skip (0/0)'],
      ['xfail', 'xfail (0/2)'],
      ['xpass', 'xpass (2/2)'],
    ]) {
      expect(text, id).toContain(`${id} ${outcome}`);
    }
    expect(text).toContain('Tags: billing regression');
    // The reasons that the run recorded: a mark, and the error of the last trial.
    expect(text).toContain('not now');
    expect(text).toContain('known bug');
    expect(text).toContain('Error: HTTP 503');
    // A case that did not run has no trial.
    expect(text).toContain('skip skip (0/0) not now No trial ran.');
  });

  it('lists the trials of a case with their input, output, scores, judge and error', () => {
    const text = visibleText(pageOf(page, 'run-1'));

    expect(text).toContain(
      'Trial 1 pass Input flaky Output right Scores exact@1 pass 1.00 expected right, got right',
    );
    expect(text).toContain(
      'Trial 2 fail Input flaky Output wrong Scores exact@1 fail 0.00 expected right, got wrong',
    );
    // The judge of a score: its template, model and prompt hash, the hash cut and whole in a title.
    expect(text).toContain(
      'tone@1 pass 1.00 polite & <i>clear</i> Judge: template rubric@1 · model openai:gpt-5.2 · prompt hash sha256:abababababab…',
    );
    expect(pageOf(page, 'run-1')).toContain(`title="${TONE_HASH}"`);
    // The task threw: the trial has the error, no score and no output.
    expect(text).toContain(
      'Trial 1 fail Input threw Output None: the task threw. Error TypeError: bad <b>input</b>',
    );
  });

  it('shows a trial without its attachment as not recorded', () => {
    const only = new Map([['pass', [{ trial: 1, outcome: 'pass' as const, scores: [] }]]]);

    const partial = renderReport(summary(), 'html', new Map([[newer, only]]));

    expect(visibleText(pageOf(partial, 'run-0'))).toContain(
      'Trial 1 pass Input and output Not recorded.',
    );
    // The run that has no trials in the result has no page and no link.
    expect(pageIds(partial)).toEqual(['run-0']);
    expect(pageOf(partial, 'run-0')).toContain(newer);
    expect(partial).not.toContain(`href="#run-1"`);
  });

  it('writes no page and no link without trials, and the same Markdown with them', () => {
    const without = renderReport(summary(), 'html');

    expect(without).not.toContain('<section class="run-page"');
    expect(without).not.toMatch(/href="#run-/);
    expect(renderReport(summary(), 'markdown', trials)).toBe(renderReport(summary(), 'markdown'));
    // The trials are not in the summary, so they are not in its JSON either.
    expect(JSON.stringify(summary())).not.toContain('polite');
  });

  it('writes a page for each run of the window only', async () => {
    const latest = summary({ last: 1 });

    const window = renderReport(latest, 'html', await readTrials(summaryRuns(latest)));

    expect(pageIds(window)).toEqual(['run-0']);
    expect(pageOf(window, 'run-0')).toContain(newer);
    expect(window).not.toContain(older);
  });

  it('lists the cases of a run that did not complete, and says that it did not', async () => {
    const cutOff = join(dir, 'cut-off');
    await withClock(() =>
      recordCutOff(cutOff, {
        time: '2026-10-03T10:00:00.000Z',
        labels: { model: 'model-y', prompt: 'p@1' },
        script: { a: ['pass', 'pass', 'pass'], b: ['pass', 'pass', 'pass'] },
      }),
    );
    const read = await readHistory([cutOff]);
    const incomplete = summarizeHistory(read.runs, { by: ['model'] });

    const html = renderReport(incomplete, 'html', await readTrials(summaryRuns(incomplete)));

    const text = visibleText(pageOf(html, 'run-0'));
    expect(text).toContain('incomplete');
    // The file ends after the first case, so the page has that case with its three trials.
    expect(text).toContain('a pass (3/3)');
    expect(text).not.toContain('b pass');
    expect(text).toContain('Trial 3 pass Input a Output right');
  });
});

/** A case, as a report reads it from the events. */
function caseOf(caseId: string, extra: Partial<CaseRecord> = {}): CaseRecord {
  return { caseId, tags: [], outcome: 'pass', passes: 1, failures: 0, errors: 0, ...extra };
}

/** A trial that passed, with the output of its task call. */
function trialWith(output: unknown, extra: Partial<TrialRecord> = {}): TrialRecord {
  return { trial: 1, outcome: 'pass', scores: [], run: { input: 'q', output }, ...extra };
}

/** The markup of one case with one trial. */
function listOf(output: unknown, extra: Partial<TrialRecord> = {}): string {
  return caseList('run-0', [caseOf('c')], new Map([['c', [trialWith(output, extra)]]])).text;
}

describe('escaping', () => {
  const NASTY = `<img src=x onerror=alert(1)>"'&</script>`;
  const ESCAPED = '&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&lt;/script&gt;';

  it('escapes each text from the history, in a text and in an attribute', () => {
    const markup = caseList(
      'run-0',
      [caseOf(NASTY, { tags: [NASTY], reason: NASTY, outcome: 'fail' })],
      new Map([
        [
          NASTY,
          [
            {
              trial: 1,
              outcome: 'fail',
              error: NASTY,
              scores: [
                {
                  name: NASTY,
                  version: NASTY,
                  value: 0,
                  pass: false,
                  reason: NASTY,
                  judge: { template: NASTY, model: NASTY, promptHash: NASTY },
                },
              ],
              run: { input: NASTY, output: { [NASTY]: NASTY } },
            },
          ],
        ],
      ]),
    ).text;

    expect(markup).not.toMatch(/<img/);
    expect(markup).not.toContain('</script>');
    // The case id, a tag, the reason, the input, the error, the score and the judge, each escaped.
    expect(markup.split(ESCAPED).length - 1).toBeGreaterThanOrEqual(12);
    // The output is JSON text, so the quotes in it are escaped twice: for JSON, and for HTML.
    expect(markup).toContain(
      '&quot;&lt;img src=x onerror=alert(1)&gt;\\&quot;&#39;&amp;&lt;/script&gt;&quot;: ',
    );
    // An attribute cannot be left: the judge title holds the escaped text.
    expect(markup).toContain(`title="${ESCAPED}"`);
  });

  it('escapes a whole report, the eval name and the labels too', async () => {
    const definition: EvalDefinition<string, string, string> = {
      ...EVERY_OUTCOME,
      name: NASTY,
      dataset: {
        id: NASTY,
        cases: [{ id: NASTY, input: NASTY, expected: NASTY, tags: [NASTY] }],
      },
      async task() {
        return NASTY;
      },
    };
    const nasty = join(dir, 'nasty');
    await writeRun(nasty, '2026-10-04T10:00:00.000Z', {
      definition,
      labels: { model: NASTY, prompt: NASTY },
    });
    const read = await readHistory([nasty]);
    const nastySummary = summarizeHistory(read.runs);

    const html = renderReport(nastySummary, 'html', await readTrials(summaryRuns(nastySummary)));

    expect(html).not.toMatch(/<img/);
    expect(html).not.toMatch(/<script/);
    expect(html).not.toContain('onerror=alert(1)>');
    expect(html).toContain(ESCAPED);
    expect(visibleText(pageOf(html, 'run-0'))).toContain(`Input ${NASTY} Output ${NASTY}`);
  });
});

describe('long texts', () => {
  const LIMIT = 300;

  /** The start of a text that the page cut, and the whole text. */
  const clipped = (markup: string) => ({
    preview: markup.match(/<span class="preview text">([\s\S]*?)<\/span>/)?.[1],
    whole: markup.match(/<\/summary>\s*<div class="text">([\s\S]*?)<\/div>/)?.[1],
  });

  it('shows a text of the limit whole, and no click', () => {
    const markup = listOf('a'.repeat(LIMIT));

    expect(markup).not.toContain('<details class="clip">');
    expect(markup).toContain(`<div class="text">${'a'.repeat(LIMIT)}</div>`);
  });

  it('cuts a longer text to its start, and keeps the whole text behind a click', () => {
    const text = `${'a'.repeat(LIMIT)}b${'c'.repeat(699)}`;

    const markup = listOf(text);

    expect(clipped(markup)).toEqual({ preview: `${'a'.repeat(LIMIT)}…`, whole: text });
    expect(markup).toContain('Show all 1000 characters');
    // The input of the same trial is short, so it has no click.
    expect(markup.match(/<details class="clip">/g)).toHaveLength(1);
  });

  it('cuts at a character, not in the middle of a surrogate pair', () => {
    const before = listOf(`${'a'.repeat(LIMIT - 1)}😀${'b'.repeat(50)}`);
    // The preview counts Unicode characters, including the whole emoji.
    expect(clipped(before).preview).toBe(`${'a'.repeat(LIMIT - 1)}😀…`);

    const whole = listOf(`${'a'.repeat(LIMIT - 2)}😀${'b'.repeat(50)}`);
    expect(clipped(whole).preview).toBe(`${'a'.repeat(LIMIT - 2)}😀b…`);
    // The start never ends in half of a pair.
    expect(clipped(before).preview).not.toMatch(/[\ud800-\udbff]…/);
  });

  it('cuts the reason of a case and the error of a trial as well as the output', () => {
    const long = 'x'.repeat(LIMIT + 1);

    const markup = caseList(
      'run-0',
      [caseOf('c', { reason: long })],
      new Map([['c', [trialWith('ok', { outcome: 'error', error: long })]]]),
    ).text;

    expect(markup.match(/<details class="clip">/g)).toHaveLength(2);
  });

  it('shows a value that is not text as indented JSON, and an empty text as empty', () => {
    const markup = listOf({ label: 'bug', tags: ['a', 'b'] });

    expect(visibleText(markup)).toContain('Output { "label": "bug", "tags": [ "a", "b" ] }');
    expect(markup).toContain('{\n  &quot;label&quot;: &quot;bug&quot;');
    expect(visibleText(listOf(''))).toContain('Output (empty)');
    expect(visibleText(listOf(null))).toContain('Output null');
  });
});

describe('the order of the cases', () => {
  it('lists the cases by id, with numbers in order, whatever the order of the events', () => {
    const markup = caseList(
      'run-0',
      ['case-10', 'case-2', 'case-1'].map((id) => caseOf(id)),
      new Map(),
    ).text;

    const ids = [...markup.matchAll(/<h4><code>([^<]*)<\/code>/g)].map(([, id]) => id);
    expect(ids).toEqual(['case-1', 'case-2', 'case-10']);
  });

  it('says so when no case completed', () => {
    expect(visibleText(caseList('run-0', [], new Map()).text)).toBe('No case completed.');
  });
});
