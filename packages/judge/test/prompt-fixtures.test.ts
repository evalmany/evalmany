import { readdirSync, readFileSync } from 'node:fs';
import type { Span } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { classifierJudge, rubricJudge, trajectoryJudge } from '../src/index.js';
import { EVIDENCE_FIELDS } from '../src/template.js';
import {
  aCase,
  type FakeModel,
  fakeContext,
  fakeModel,
  looseMetricJudge,
  promptHashOf,
  shippedMetrics,
  shippedTemplates,
} from './helpers.js';

/** A row for `rubricJudge`, `classifierJudge` or `trajectoryJudge`. */
interface GenericRow {
  id?: string;
  kind: 'rubric' | 'classifier' | 'trajectory';
  version: string;
  rubric: string;
  input: unknown;
  output: string;
  expected: unknown;
  context: string | null;
  choices: Record<string, number> | null;
  system: string;
  user: string;
  promptHash: string;
  spans?: Span[] | null;
  transcript?: string | null;
  schema?: Record<string, unknown>;
}

/**
 * A row for `metricJudge`. `evidence` is the output that the judge reads. A key that the metric does
 * not declare is in it too, and no prompt may show its value.
 */
interface MetricRow {
  id: string;
  kind: 'metric';
  version: string;
  rubric: string;
  evidence: Record<string, unknown>;
  choices: Record<string, number> | null;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  promptHash: string;
}

const cases = ['cases.json', 'metric-recipes.json'].flatMap(
  (file) =>
    JSON.parse(
      readFileSync(
        new URL(`../../../spec/fixtures/judge-prompts/${file}`, import.meta.url),
        'utf8',
      ),
    ) as (GenericRow | MetricRow)[],
);

function expectSchemaAndPrivacy(row: GenericRow, model: FakeModel) {
  if (!row.schema) return;
  expect(model.requests[0]?.jsonSchema).toEqual({ name: row.id, schema: row.schema });
  expect(model.requests[0]).not.toHaveProperty('temperature');
  expect(model.userPrompt()).not.toContain('PRIVATE REFERENCE MUST NOT BE SENT');
  expect(model.userPrompt()).not.toContain('PRIVATE ATTRIBUTE MUST NOT BE SENT');
  expect(model.userPrompt()).not.toContain('<expected>');
  expect(model.userPrompt().includes('<context>')).toBe(row.context !== null);
}

async function expectMetricPrompt(row: MetricRow) {
  const metric = shippedMetrics().find((item) => item.template.id === row.id);
  if (metric === undefined) throw new Error(`${row.id} is no built-in metric`);
  const { template } = metric;
  const declared: readonly string[] = template.evidence ?? [];
  const [label] = Object.keys(row.choices ?? {});
  const model = fakeModel([
    label === undefined ? '{"reason":"r","pass":true}' : JSON.stringify({ reason: 'r', label }),
  ]);
  const judge = looseMetricJudge(metric, { model, rubric: row.rubric });
  const score = await judge.score({
    evalCase: aCase('case', 'input'),
    output: row.evidence,
    ctx: fakeContext(),
  });
  expect(judge.version).toBe(`${row.id}@${row.version}`);
  expect(model.systemPrompt()).toBe(row.system);
  expect(model.userPrompt()).toBe(row.user);
  expect(promptHashOf(score)).toBe(row.promptHash);
  expect(model.requests[0]?.jsonSchema).toEqual({ name: row.id, schema: row.schema });
  expect(model.requests[0]).not.toHaveProperty('temperature');
  expect(row.choices).toEqual(template.choices ?? null);
  // Only the declared fields are sent: each has its tag, and no other field has one.
  for (const field of EVIDENCE_FIELDS) {
    expect(model.userPrompt().includes(`<${field}>`)).toBe(declared.includes(field));
  }
  const undeclared = Object.entries(row.evidence).filter(([key]) => !declared.includes(key));
  expect(undeclared.length, 'the row has a key that the metric does not read').toBeGreaterThan(0);
  for (const [, value] of undeclared) {
    expect(model.systemPrompt()).not.toContain(String(value));
    expect(model.userPrompt()).not.toContain(String(value));
  }
  // A value that looks like a placeholder or a closing tag stays data: the prompt is the template
  // with each value in its slot, in one pass.
  const texts: Record<string, string> = {};
  for (const field of declared) {
    const value = row.evidence[field];
    texts[field] = Array.isArray(value)
      ? canonicalJson(value.map((text, index) => ({ id: index + 1, text })))
      : String(value);
  }
  expect(row.user).toBe(
    template.user.replace(/\{\{(\w+)\}\}/g, (_, name: string) => texts[name] ?? ''),
  );
}

describe('shared assembled prompts', () => {
  it.each(cases)('$id $kind version $version', async (row) => {
    if (row.kind === 'metric') {
      await expectMetricPrompt(row);
      return;
    }
    const reply =
      row.kind === 'classifier'
        ? JSON.stringify({ reason: 'r', label: Object.keys(row.choices ?? {})[0] })
        : '{"reason":"r","pass":true}';
    const model = fakeModel([reply]);
    const template = shippedTemplates().find((item) => item.id === row.id);
    const common = {
      model,
      rubric: row.rubric,
      ...(row.context !== null && { context: () => row.context as string }),
      ...(template && { template }),
    };
    const makeJudge = () => {
      if (row.kind === 'trajectory') return trajectoryJudge(common);
      if (row.kind === 'classifier')
        return classifierJudge({ ...common, choices: row.choices ?? {} });
      return rubricJudge(common);
    };
    const judge = makeJudge();
    const score = await judge.score({
      evalCase: aCase('case', row.input, row.expected),
      output: row.output,
      ctx: fakeContext(),
      ...(row.spans && { spans: row.spans }),
    });
    expect(judge.version).toBe(`${row.id ?? row.kind}@${row.version}`);
    expect(model.systemPrompt()).toBe(row.system);
    expect(model.userPrompt()).toBe(row.user);
    expect(promptHashOf(score)).toBe(row.promptHash);
    expectSchemaAndPrivacy(row, model);
    if (row.transcript) expect(model.userPrompt()).toContain(row.transcript);
  });
});

it('has a prompt row for each metric template of spec, and none for another id or version', () => {
  const generic = ['rubric', 'classifier', 'trajectory'];
  const templates = readdirSync(new URL('../../../spec/judge-templates/', import.meta.url))
    .filter((file) => file.endsWith('.json') && file !== 'parts.json')
    .map((file) => file.replace(/\.v(\d+)\.json$/, '@$1'))
    .filter((name) => !generic.includes(name.slice(0, name.lastIndexOf('@'))))
    .sort();
  const rows = cases.flatMap(({ id, version }) => (id === undefined ? [] : [`${id}@${version}`]));
  expect(rows.sort()).toEqual(templates);
});
