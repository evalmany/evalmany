import { readdirSync, readFileSync } from 'node:fs';
import type { Span } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { classifierJudge, rubricJudge, trajectoryJudge } from '../src/index.js';
import * as shipped from '../src/templates.js';
import { aCase, type FakeModel, fakeContext, fakeModel, promptHashOf } from './helpers.js';

interface PromptCase {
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

const cases = ['cases.json', 'metric-recipes.json'].flatMap(
  (file) =>
    JSON.parse(
      readFileSync(
        new URL(`../../../spec/fixtures/judge-prompts/${file}`, import.meta.url),
        'utf8',
      ),
    ) as PromptCase[],
);

function referenceAnswer(value: unknown): string {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('referenceAnswer' in value) ||
    typeof value.referenceAnswer !== 'string'
  ) {
    throw new Error('Expected a reference answer');
  }
  return value.referenceAnswer;
}

function expectSchemaAndPrivacy(row: PromptCase, model: FakeModel) {
  if (!row.schema) return;
  expect(model.requests[0]?.jsonSchema).toEqual({ name: row.id, schema: row.schema });
  expect(model.requests[0]).not.toHaveProperty('temperature');
  expect(model.userPrompt()).not.toContain('PRIVATE REFERENCE MUST NOT BE SENT');
  expect(model.userPrompt()).not.toContain('PRIVATE ATTRIBUTE MUST NOT BE SENT');
  if (row.id === 'rag-context-ranking' || row.id === 'rag-reference-coverage') {
    expect(model.userPrompt()).toContain(referenceAnswer(row.expected));
    expect(model.userPrompt()).toContain('<expected>');
  } else {
    expect(model.userPrompt()).not.toContain('<expected>');
  }
  expect(model.userPrompt().includes('<context>')).toBe(row.context !== null);
}

describe('shared assembled prompts', () => {
  it.each(cases)('$id $kind version $version', async (row) => {
    const reply =
      row.kind === 'classifier'
        ? JSON.stringify({ reason: 'r', label: Object.keys(row.choices ?? {})[0] })
        : '{"reason":"r","pass":true}';
    const model = fakeModel([reply]);
    const template = Object.values(shipped).find((item) => item.id === row.id);
    const common = {
      model,
      rubric: row.rubric,
      ...(row.context !== null && { context: () => row.context as string }),
      ...((row.id === 'rag-context-ranking' || row.id === 'rag-reference-coverage') && {
        expected: referenceAnswer,
      }),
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

it('has a prompt row for each metric template of spec, and none for another id', () => {
  const generic = ['rubric', 'classifier', 'trajectory'];
  const templates = readdirSync(new URL('../../../spec/judge-templates/', import.meta.url))
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.replace(/\.v\d+\.json$/, ''))
    .filter((id) => !generic.includes(id))
    .sort();
  const rows = cases.flatMap(({ id }) => (id === undefined ? [] : [id])).sort();
  expect(rows).toEqual(templates);
});
