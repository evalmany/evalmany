import { readFileSync } from 'node:fs';
import { runEval, type Scorer, type ScoreValue, type Span } from '@trialkit/core';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { describe, expect, it, vi } from 'vitest';
import { EVIDENCE_FIELDS, type Metric } from '../src/template.js';
import {
  aCase,
  choiceText,
  type FakeModel,
  fakeContext,
  fakeModel,
  looseMetricJudge,
  promptHashOf,
  rejection,
  shippedMetrics,
  verdictText,
} from './helpers.js';

// spec/fixtures/metric-evidence.json pins how a metric judge reads evidence. The Python judge reads
// the same file. Each row goes through the public `metricJudge` with a fake model.

interface FieldRow {
  why: string;
  value?: unknown;
  absent?: true;
  text?: string;
  /** A row of the `target` block: the text that replaces `{{conversation}}`, which ends at the target. */
  conversation?: string;
  error?: string;
}
interface FieldBlock {
  field: string;
  metric: string;
  evidence: Record<string, unknown>;
  valid: FieldRow[];
  invalid: FieldRow[];
}
interface PromptRow {
  why: string;
  metric: string;
  evidence: Record<string, unknown>;
  /** The spans that the trial recorded, for a metric that declares `spans`. */
  spans?: Span[];
  rubric: string | null;
  system: string;
  user: string;
  promptHash: string;
  settings: Record<string, unknown>;
  settingsHash: string;
}
interface MisuseRow {
  why: string;
  metric: string;
  evidence?: unknown;
  /** The spans of the trial. A row without them has none. */
  spans?: Span[];
  picker?: true;
  expected?: unknown;
  error: string;
}
interface RubricRow {
  why: string;
  metric: string;
  rubric: string | null;
  error: string;
}
interface Fixture {
  caseId: string;
  /** The spans of the trial in the rows of the field blocks. */
  spans: Span[];
  fields: FieldBlock[];
  metrics: PromptRow[];
  misuse: MisuseRow[];
  rubric: RubricRow[];
}

/** An object in an object, `levels` deep, under the key `k`; the innermost one is empty. */
function nestedObjects(levels: number): unknown {
  let value: unknown = {};
  for (let level = 1; level < levels; level++) value = { k: value };
  return value;
}

/**
 * The tags of spec/values.md that this fixture uses: a number that JSON cannot write
 * (`{ "$number": "NaN" }`) and an object with many levels (`{ "$nested": { "levels": 499,
 * "of": "objects" } }`).
 */
function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first?.[0].startsWith('$')) {
    if (first[0] === '$number') return Number(first[1]);
    if (first[0] === '$nested') {
      const { levels, of } = first[1] as { levels: number; of: string };
      if (of === 'objects') return nestedObjects(levels);
    }
    throw new Error(`the fixture has the tag ${first[0]}, which this test does not read`);
  }
  return Object.fromEntries(entries.map(([key, member]) => [key, revive(member)]));
}

const fixture = revive(
  JSON.parse(
    readFileSync(new URL('../../../spec/fixtures/metric-evidence.json', import.meta.url), 'utf8'),
  ),
) as Fixture;
const { caseId } = fixture;
const metrics = shippedMetrics();

/** The built-in metric that a row names as `<id>@<version>`. */
function metricOf(name: string): Metric<never, string> {
  const found = metrics.find(({ template }) => `${template.id}@${template.version}` === name);
  if (found === undefined)
    throw new Error(`the fixture names ${name}, which is no built-in metric`);
  return found;
}

/** A model that gives the reply that the metric reads: a pass, or its first label. */
function modelFor(metric: Metric<never, string>): FakeModel {
  const [label] = Object.keys(metric.template.choices ?? {});
  return fakeModel([label === undefined ? verdictText(true) : choiceText(label)]);
}

const withName = (message: string) => message.replaceAll('{fn}', 'metricJudge');

/** Scores `output` as the evidence of the case of the rows, in a trial that recorded `spans`. */
async function score(
  judge: Scorer<unknown, unknown, unknown>,
  output: unknown,
  expected?: unknown,
  spans?: Span[],
): Promise<ScoreValue> {
  return judge.score({
    evalCase: aCase(caseId, 'input', expected),
    output,
    ctx: fakeContext(),
    ...(spans && { spans }),
  });
}

/** The outcome of the case in a run: misuse must end it in `error`, not `fail`. */
async function outcomeOf(
  judge: Scorer<unknown, unknown, unknown>,
  output: unknown,
  expected?: unknown,
  spans: Span[] = [],
) {
  const { cases } = await runEval({
    name: 'metric evidence',
    dataset: { cases: [aCase(caseId, 'input', expected)] },
    task: (_input, ctx) => {
      for (const span of spans) ctx.span(span);
      return output;
    },
    scorers: [judge],
  });
  return cases[0]?.outcome;
}

/** What `make` throws. Fails when it does not throw an `Error`. */
function thrownBy(make: () => unknown): Error {
  try {
    make();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`threw a value that is not an Error: ${String(error)}`);
  }
  throw new Error('nothing was thrown');
}

it('has a block for each evidence field, and rows of each kind', () => {
  // The recorded spans are no field of the evidence: the rows of `misuse` and `metrics` pin them.
  const suppliedFields = EVIDENCE_FIELDS.filter((field) => field !== 'spans');
  expect(fixture.fields.map(({ field }) => field).sort()).toEqual([...suppliedFields].sort());
  for (const { field, valid, invalid } of fixture.fields) {
    expect(valid.length, `valid rows of ${field}`).toBeGreaterThan(0);
    expect(invalid.length, `invalid rows of ${field}`).toBeGreaterThan(0);
  }
  const outputs = fixture.metrics.map((row) => metricOf(row.metric).template.output);
  expect(outputs).toEqual(expect.arrayContaining(['verdict', 'choice']));
  expect(fixture.metrics.some((row) => row.rubric !== null)).toBe(true);
  expect(fixture.metrics.some((row) => row.spans !== undefined)).toBe(true);
  expect(fixture.spans.length).toBeGreaterThan(0);
  expect(fixture.misuse.some((row) => row.picker)).toBe(true);
  expect(fixture.misuse.some((row) => row.spans?.length === 0)).toBe(true);
  expect(fixture.rubric.length).toBeGreaterThan(0);
});

describe.each(fixture.fields)('evidence field $field', (block) => {
  const metric = metricOf(block.metric);
  /** The valid evidence of the block, with the value of a row in the field, or without the field. */
  const evidenceOf = ({ value, absent }: FieldRow) => {
    const evidence = { ...block.evidence };
    if (absent) delete evidence[block.field];
    else evidence[block.field] = value;
    return evidence;
  };

  it.each(block.valid)('shows a valid value as it is: $why', async (row) => {
    const model = modelFor(metric);
    await score(looseMetricJudge(metric, { model }), evidenceOf(row), undefined, fixture.spans);
    expect(model.requests).toHaveLength(1);
    expect(model.userPrompt()).toContain(`<${block.field}>\n${row.text}\n</${block.field}>`);
    if (row.conversation !== undefined) {
      expect(model.userPrompt()).toContain(`<conversation>\n${row.conversation}\n</conversation>`);
    }
  });

  it.each(block.invalid)('refuses an invalid value as misuse: $why', async (row) => {
    const model = modelFor(metric);
    const judge = looseMetricJudge(metric, { model });
    const error = await rejection(score(judge, evidenceOf(row), undefined, fixture.spans));
    expect(error.message).toBe(withName(row.error ?? ''));
    expect(await outcomeOf(judge, evidenceOf(row), undefined, fixture.spans)).toBe('error');
    expect(model.requests).toEqual([]);
  });
});

describe('whole prompts', () => {
  it.each(fixture.metrics)('$why', async (row) => {
    const metric = metricOf(row.metric);
    const model = modelFor(metric);
    const judge = looseMetricJudge(metric, {
      model,
      ...(row.rubric !== null && { rubric: row.rubric }),
    });
    const scored = await score(judge, row.evidence, undefined, row.spans);
    expect(model.systemPrompt()).toBe(row.system);
    expect(model.userPrompt()).toBe(row.user);
    expect(promptHashOf(scored)).toBe(row.promptHash);
    expect(scored.data).toMatchObject({
      judge: { ...row.settings, settingsHash: row.settingsHash },
    });
    expect(model.requests[0]?.jsonSchema).toEqual({
      name: metric.template.id,
      schema: metric.template.schema,
    });
    expect(model.requests[0]).not.toHaveProperty('temperature');
    // The hashes of the row are the hashes of its text and its settings.
    expect(`sha256:${await sha256Hex(row.system)}`).toBe(row.promptHash);
    expect(`sha256:${await sha256Hex(canonicalJson(row.settings))}`).toBe(row.settingsHash);
  });
});

describe('misuse of the evidence as a whole', () => {
  it.each(fixture.misuse)('$why', async (row) => {
    const metric = metricOf(row.metric);
    const model = modelFor(metric);
    const pick = vi.fn(() => {
      throw new Error('the evidence picker must not be called');
    });
    const judge = looseMetricJudge(metric, { model, ...(row.picker && { evidence: pick }) });
    const output = row.picker ? 'the output of the task' : row.evidence;
    const error = await rejection(score(judge, output, row.expected, row.spans));
    expect(error.message).toBe(withName(row.error));
    expect(await outcomeOf(judge, output, row.expected, row.spans)).toBe('error');
    expect(pick).not.toHaveBeenCalled();
    expect(model.requests).toEqual([]);
  });
});

describe('the rubric', () => {
  it.each(fixture.rubric)('$why', (row) => {
    const metric = metricOf(row.metric);
    const model = modelFor(metric);
    const make = () =>
      looseMetricJudge(metric, { model, ...(row.rubric !== null && { rubric: row.rubric }) });
    const error = thrownBy(make);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(withName(row.error));
    expect(model.requests).toEqual([]);
  });
});
