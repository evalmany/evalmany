// Generated runs for the properties of `trialkit compare`, `trialkit report` and the JUnit
// reporters: runs with labels, config, tags, trials with scores, usage, spans, logs and errors, set
// checks, and runs that stopped or never completed. A run is a plain description, so that fast-check
// can shrink it, and `runEvents` makes its events.
import fc from 'fast-check';

const hash = (digit) => `sha256:${digit.repeat(64)}`;

/** A time as the text that the events carry: `day` of November 2026, `second` seconds after 10:00. */
function timeText(day, second) {
  return new Date(Date.UTC(2026, 10, day, 10, 0, second)).toISOString();
}

// Names and ids that sort and print oddly, so that the display order and the Markdown escapes get
// tested. A comparison takes its case ids from `CASE_IDS` in a shuffled order.
export const EVAL_NAMES = ['classify', 'eval-2', 'eval-10', 'é', 'a|b'];
export const CASE_IDS = [
  'case-1',
  'case-2',
  'case-10',
  'case-01',
  'z',
  'B',
  'é',
  '😀',
  'a|b',
  '`t`',
  '*s*',
  '<tag>',
  '[l](x)',
  'nel\u0085x',
  'ls\u2028x',
  'tab\tx',
  '00',
  'x'.repeat(40),
];
/** Text for reasons, messages and label values, with what Markdown reads as markup. */
export const REASONS = [
  'wrong',
  'expected billing',
  'line1\nline2',
  '|pipe|',
  '*star*',
  '`code` and <b>',
  'x'.repeat(350),
  '😀'.repeat(150),
  '  padded  ',
];
const CONFIGS = [
  { config: { model: 'a' }, hash: hash('1') },
  { config: { model: 'b', temperature: 0.5 }, hash: hash('2') },
  { config: { effort: 'low', nested: { deep: [1, 'x'] }, 10: 1, 2: 'two' }, hash: hash('3') },
];
const JSONISH = [null, 1, 1.5, 'x', true, [1, 2], { a: 1 }, 'sha'.repeat(30), '', 'null'];

const count = fc.integer({ min: 0, max: 5000 });
const usage = fc.record(
  {
    inputTokens: count,
    outputTokens: count,
    cachedInputTokens: fc.integer({ min: 0, max: 100 }),
    reasoningTokens: fc.integer({ min: 0, max: 100 }),
    cost: fc.constantFrom(0, 0.001, 0.0125, 0.5, 1.005, 0.1 + 0.2),
  },
  { requiredKeys: [] },
);

/** Mostly two decimals, so that the sum of several durations is not a binary-exact number. */
const duration = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.integer({ min: 0, max: 100_000 }).map((hundredths) => hundredths / 100),
  },
  { weight: 1, arbitrary: fc.constantFrom(0, 0.5, 12.5, 62.5, 1234.5, 59_950) },
);

function withoutUndefined(record) {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

/** A score: a plain one, one of a judge (`data.judge`), or one of a pairwise judge. */
function scoreArbitrary(words) {
  const plain = fc.record(
    {
      name: fc.constantFrom('category', 'tone'),
      version: fc.constantFrom('1', '2', '10'),
      value: fc.constantFrom(0, 1, 0.5, 0.25, 0.123456789),
      pass: fc.boolean(),
      reason: words,
    },
    { requiredKeys: ['name', 'version', 'value', 'pass'] },
  );
  const judge = fc.record(
    {
      template: fc.constantFrom('faithfulness@1', 'faithfulness@2'),
      model: fc.constantFrom('openai:gpt-5.2', 'anthropic:claude'),
      promptHash: fc.constantFrom(hash('a'), hash('b')),
      settingsHash: fc.constantFrom(hash('c'), hash('d')),
      promptSource: fc.constantFrom('built-in', 'override'),
    },
    { requiredKeys: ['template', 'model', 'promptHash'] },
  );
  const preference = fc.record(
    {
      label: fc.constantFrom('candidate', 'baseline', 'tie', 'weird'),
      orderConsistent: fc.boolean(),
    },
    { requiredKeys: ['label'] },
  );
  return fc.oneof(
    { weight: 3, arbitrary: plain },
    {
      weight: 1,
      arbitrary: fc
        .tuple(plain, judge)
        .map(([score, recorded]) => ({ ...score, data: { judge: withoutUndefined(recorded) } })),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(plain, preference)
        .map(([score, data]) => ({ ...score, version: 'preference@1', data })),
    },
  );
}

function trialArbitrary(words) {
  const span = fc.record({
    name: fc.constantFrom('agent run*', 'a|b', 'step', 'lookup'),
    status: fc.constantFrom('ok', 'error'),
    content: words,
    nested: fc.boolean(),
  });
  const log = fc.record(
    {
      gap: fc.boolean(),
      offsetMs: fc.constantFrom(0, 12.5),
      message: words,
      data: fc.constantFrom(...JSONISH),
    },
    { requiredKeys: ['gap', 'offsetMs', 'message'] },
  );
  const error = fc.record(
    {
      name: fc.constantFrom('TimeoutError', 'Error', 'TypeError'),
      message: words,
      stack: words,
      cause: fc.record({ name: fc.constantFrom('Error', 'RangeError'), message: words }),
    },
    { requiredKeys: ['name', 'message'] },
  );
  return fc.record(
    {
      outcome: fc.constantFrom('pass', 'pass', 'fail', 'error'),
      durationMs: duration,
      usage,
      scorerUsage: usage,
      scores: fc.array(scoreArbitrary(words), { maxLength: 2 }),
      metrics: fc.constantFrom({ latencyMs: 12.5 }, { latencyMs: 0.333333333333, chunks: 3 }),
      spans: fc.array(span, { minLength: 1, maxLength: 3 }),
      logs: fc.array(log, { maxLength: 2 }),
      error,
    },
    { requiredKeys: ['outcome', 'durationMs', 'scores', 'logs'] },
  );
}

/**
 * A run. `words` is the text of reasons, messages and label values, `evalName` the name of its
 * eval, `model` the value of its label `model`, and `caseIds` a list of distinct ids, one for each
 * case.
 */
export function runArbitrary({
  words,
  evalName = fc.constantFrom(...EVAL_NAMES),
  model = fc.constantFrom('alpha', 'beta'),
  caseIds = fc.shuffledSubarray(CASE_IDS, { minLength: 1, maxLength: 6 }),
}) {
  const caseOf = (id) =>
    fc.record(
      {
        id: fc.constant(id),
        tags: fc.subarray(['regression', 'plain', 'slow']),
        trials: fc.array(trialArbitrary(words), { minLength: 1, maxLength: 5 }),
        // A case whose trial durations add up to a rounding tie (see `tiedDurations`).
        tie: fc.oneof(
          { weight: 2, arbitrary: fc.constant(undefined) },
          { weight: 1, arbitrary: fc.integer({ min: 0, max: 9 }) },
        ),
        mark: fc.oneof(
          { weight: 8, arbitrary: fc.constant(undefined) },
          { weight: 1, arbitrary: fc.constantFrom('skip', 'xfail', 'xpass') },
        ),
        reason: words,
        inputHash: fc.oneof(
          { weight: 5, arbitrary: fc.constant(undefined) },
          { weight: 5, arbitrary: fc.constant(hash('e')) },
          { weight: 1, arbitrary: fc.constant(hash('f')) },
        ),
      },
      { requiredKeys: ['id', 'tags', 'trials', 'tie', 'mark', 'inputHash'] },
    );
  const check = fc.record(
    {
      name: fc.constantFrom('c1', 'c2', 'check-10', 'check-2', 'é'),
      outcome: fc.constantFrom('pass', 'pass', 'fail', 'error', 'skip'),
      value: fc.constantFrom(0, 0.5, 1, 2),
      reason: words,
    },
    { requiredKeys: ['name', 'outcome'] },
  );
  return fc.record(
    {
      evalName,
      model,
      prompt: fc.constantFrom('v1', 'v2', 'v10'),
      commit: words,
      extraLabel: fc.tuple(words, words),
      config: fc.integer({ min: 0, max: CONFIGS.length - 1 }),
      datasetHash: fc.constantFrom(hash('0'), hash('9')),
      minute: fc.integer({ min: 0, max: 300 }),
      complete: fc.oneof(
        { weight: 8, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      stoppedBy: fc.oneof(
        { weight: 7, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.constantFrom('tokenBudget', 'runTimeout', 'maxErrors') },
      ),
      verdict: fc.constantFrom('all', 'majority', { atLeast: 2 }),
      earlyStop: fc.boolean(),
      cases: caseIds.chain((ids) => fc.tuple(...ids.map(caseOf))),
      checks: fc.uniqueArray(check, { selector: ({ name }) => name, maxLength: 3 }),
      summaryUsage: usage,
    },
    {
      requiredKeys: [
        'evalName',
        'model',
        'prompt',
        'minute',
        'complete',
        'stoppedBy',
        'verdict',
        'earlyStop',
        'cases',
      ],
    },
  );
}

function trialEvents(event, caseId, number, trial) {
  const lines = [event('TrialStarted', { caseId, trial: number })];
  trial.logs.forEach((log, index) => {
    const value = {
      sequence: log.gap ? index + 2 : index + 1,
      offsetMs: log.offsetMs,
      message: log.message,
      ...(log.data !== undefined && { data: log.data }),
    };
    lines.push(event('AttachmentAdded', { caseId, trial: number, name: 'trialkit.log.v1', value }));
  });
  const spans = (trial.spans ?? []).map((span, index) => ({
    name: span.name,
    spanId: `s${index}`,
    ...(span.nested && index > 0 && { parentSpanId: `s${index - 1}` }),
    start: index * 10,
    end: index * 10 + 5,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.input.messages': [{ role: 'user', content: span.content }],
    },
    status: span.status,
  }));
  lines.push(
    event('TrialCompleted', {
      caseId,
      trial: number,
      outcome: trial.outcome,
      scores: trial.scores,
      durationMs: trial.durationMs,
      ...(trial.usage !== undefined && { usage: trial.usage }),
      ...(trial.scorerUsage !== undefined && {
        usageBy: { task: trial.usage ?? {}, scorers: trial.scorerUsage },
      }),
      ...(trial.metrics !== undefined && { metrics: trial.metrics }),
      ...(spans.length > 0 && { spans }),
      ...(trial.outcome === 'error' && trial.error !== undefined && { error: trial.error }),
    }),
  );
  return lines;
}

/**
 * The durations with the last one changed so that their sum is, in hundredths of a millisecond, a
 * whole number of milliseconds and a half. Add such durations in another order, or with
 * compensation, and the sum can land on the other side of a rounding tie: the text of its seconds
 * differs (`0.357` and `0.356` for 356.5 ms). `extra` adds whole milliseconds to the last one.
 */
function tiedDurations(durations, extra) {
  const hundredths = durations.map((milliseconds) => Math.round(milliseconds * 100));
  const rest = hundredths.slice(0, -1).reduce((sum, value) => sum + value, 0);
  const total = Math.ceil((rest + 1) / 100) * 100 + 50 + extra * 100;
  return [...hundredths.slice(0, -1), total - rest].map((value) => value / 100);
}

/** The events of one case, and the outcome that its `CaseCompleted` records. */
function caseEvents(event, spec) {
  const trials = spec.mark === 'skip' ? [] : spec.trials;
  const passes = trials.filter(({ outcome }) => outcome === 'pass').length;
  const errors = trials.filter(({ outcome }) => outcome === 'error').length;
  let settled = passes * 2 > trials.length ? 'pass' : 'fail';
  if (errors > 0 && passes === 0) settled = 'error';
  if (spec.mark !== undefined) settled = spec.mark;
  const lines = [event('CaseStarted', { caseId: spec.id, tags: spec.tags })];
  const own = trials.map(({ durationMs }) => durationMs);
  const durations =
    spec.tie === undefined || trials.length < 2 ? own : tiedDurations(own, spec.tie);
  trials.forEach((trial, index) => {
    lines.push(
      ...trialEvents(event, spec.id, index + 1, { ...trial, durationMs: durations[index] }),
    );
  });
  lines.push(
    event('CaseCompleted', {
      caseId: spec.id,
      outcome: settled,
      ...(spec.reason !== undefined && settled !== 'pass' && { reason: spec.reason }),
      passes,
      failures: trials.length - passes - errors,
      errors,
      ...(spec.inputHash !== undefined && trials.length > 0 && { inputHash: spec.inputHash }),
    }),
  );
  return { outcome: settled, lines };
}

/**
 * The events of a run. `runId` names it, and `day` (of November 2026) puts it on a side of a
 * comparison: it starts `run.minute` minutes after 10:00 of that day.
 */
export function runEvents(run, { runId, day }) {
  let second = run.minute * 60;
  const event = (type, fields) => ({
    schemaVersion: 1,
    runId,
    time: timeText(day, second++),
    type,
    ...fields,
  });
  const labels = { prompt: run.prompt, model: run.model };
  if (run.commit !== undefined) labels.commit = run.commit;
  if (run.extraLabel !== undefined && run.extraLabel[0] !== '') {
    const [name, value] = run.extraLabel;
    labels[name] = value;
  }
  const chosen = CONFIGS[run.config ?? 0];
  const trials = Math.max(...run.cases.map(({ trials: list }) => list.length));
  const lines = [
    event('RunStarted', {
      evalName: run.evalName,
      dataset: { id: 'cases', hash: run.datasetHash ?? hash('0'), size: run.cases.length },
      library: { name: '@trialkit/core', version: '0.1.0' },
      policy: { trials, verdict: run.verdict, earlyStop: run.earlyStop, errorRetries: 0 },
      labels,
      ...(run.config !== undefined && { config: chosen.config, configHash: chosen.hash }),
    }),
  ];
  const totals = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  for (const spec of run.cases) {
    const { outcome, lines: caseLines } = caseEvents(event, spec);
    totals[outcome] += 1;
    lines.push(...caseLines);
  }
  const checkTotals = { pass: 0, fail: 0, error: 0, skip: 0 };
  for (const check of run.checks ?? []) {
    checkTotals[check.outcome] += 1;
    lines.push(
      event('CheckCompleted', {
        name: check.name,
        outcome: check.outcome,
        ...(check.value !== undefined && { value: check.value }),
        ...(check.reason !== undefined && { reason: check.reason }),
      }),
    );
  }
  if (run.complete) {
    lines.push(
      event('RunCompleted', {
        summary: {
          cases: totals,
          checks: checkTotals,
          ok: totals.fail === 0 && totals.error === 0,
          durationMs: 1234.5,
          ...(run.summaryUsage !== undefined && { usage: run.summaryUsage }),
          ...(run.stoppedBy !== undefined && { stoppedBy: run.stoppedBy }),
        },
      }),
    );
  }
  return lines;
}

/** The text of a JSON Lines file that holds the events of `runs`, one run after the other. */
export function historyText(runs, { side, day }) {
  const lines = runs.flatMap((run, index) =>
    runEvents(run, { runId: `${side}-run-${index}`, day }),
  );
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}
