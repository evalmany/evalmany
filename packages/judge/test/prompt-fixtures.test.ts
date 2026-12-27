import { readdirSync, readFileSync } from 'node:fs';
import type { Span } from '@evalmany/core';
import { canonicalJson } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import {
  type Conversation,
  classifierJudge,
  type JudgeTemplate,
  pairwiseJudge,
  preferenceV1,
  rubricJudge,
  trajectoryJudge,
} from '../src/index.js';
import { faithfulnessV1 } from '../src/metrics.js';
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
  match?: 'one' | 'all';
  version: string;
  rubric: string;
  input: unknown;
  output: string;
  expected: unknown;
  context: string | null;
  choices: Record<string, number> | null;
  untrustedClosingTag?: boolean;
  system: string;
  user: string;
  promptHash: string;
  spans?: Span[] | null;
  transcript?: string | null;
  schema?: Record<string, unknown>;
}

/**
 * A row for `metricJudge`. `evidence` is the output that the judge reads. A key that the metric does
 * not declare is in it too, and no prompt may show its value. A metric that declares `spans` has
 * the `spans` that the trial recorded and the `transcript` that the prompt shows for them.
 */
interface MetricRow {
  id: string;
  kind: 'metric';
  version: string;
  rubric: string;
  evidence: Record<string, unknown>;
  spans?: Span[];
  transcript?: string;
  choices: Record<string, number> | null;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  promptHash: string;
}

/**
 * The row of the pairwise template. `evidence` is the output that the judge reads, with a key that
 * no prompt may show; `users` are the user prompts of the two calls, in call order.
 */
interface PairwiseRow {
  id: string;
  kind: 'pairwise';
  version: string;
  rubric: string;
  evidence: { request: string; baseline: string; candidate: string; private: string };
  choices: Record<string, number>;
  system: string;
  users: string[];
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
    ) as (GenericRow | MetricRow | PairwiseRow)[],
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

/**
 * The text that the prompt shows for a field of a row: each rule of the spec again, written for
 * the test, so that the judge is not its own witness. `declared` are the fields of the template:
 * a metric that does not declare `target` reads none.
 */
function textOf(field: string, row: MetricRow, declared: readonly string[]): string {
  const value = row.evidence[field];
  switch (field) {
    case 'sources':
      return canonicalJson((value as string[]).map((text, index) => ({ id: index + 1, text })));
    case 'tools':
      return canonicalJson(
        (value as Record<string, unknown>[]).map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      );
    case 'successCriteria':
      return (value as string[]).map((text, index) => `${index + 1}. ${text}`).join('\n');
    case 'conversation': {
      // The rows have valid conversations: the fixture is our own data.
      const { turns } = value as Conversation;
      const target = declared.includes('target') ? row.evidence['target'] : undefined;
      const end =
        target === undefined ? turns.length : turns.findIndex((turn) => turn.id === target) + 1;
      return canonicalJson({
        turns: turns
          .slice(0, end)
          .map(({ id, role, content, toolCalls, callId, status }, index) => ({
            id,
            role,
            content,
            ...(toolCalls && { toolCalls }),
            ...(callId && { callId }),
            ...(status && { status }),
            number: index + 1,
          })),
      });
    }
    case 'mcp':
      return canonicalJson(value);
    case 'target':
      return value === undefined ? 'null' : canonicalJson(value);
    case 'spans':
      return row.transcript ?? '';
    default:
      return String(value);
  }
}

async function expectMetricPrompt(row: MetricRow) {
  const metric = shippedMetrics().find(
    (item) => item.template.id === row.id && item.template.version === row.version,
  );
  if (metric === undefined) throw new Error(`${row.id}@${row.version} is no built-in metric`);
  const { template } = metric;
  const declared: readonly string[] = template.evidence ?? [];
  const [label] = Object.keys(row.choices ?? {});
  const model = fakeModel([
    label === undefined ? '{"reason":"r","pass":true}' : JSON.stringify({ reason: 'r', label }),
  ]);
  const judge = looseMetricJudge(metric, {
    model,
    rubric: row.rubric,
    ...(template.passRule === 'required' && { passLabel: () => true }),
  });
  const score = await judge.score({
    evalCase: aCase('case', 'input'),
    output: row.evidence,
    ctx: fakeContext(),
    ...(row.spans && { spans: row.spans }),
  });
  expect(judge.version).toBe(`${row.id}@${row.version}:reply`);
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
  // The recorded spans are the transcript of the row, and nothing else of a span is sent.
  expect(declared.includes('spans')).toBe(row.spans !== undefined);
  expect(declared.includes('spans')).toBe(row.transcript !== undefined);
  const undeclared = Object.entries(row.evidence).filter(([key]) => !declared.includes(key));
  expect(undeclared.length, 'the row has a key that the metric does not read').toBeGreaterThan(0);
  for (const [, value] of undeclared) {
    expect(model.systemPrompt()).not.toContain(String(value));
    expect(model.userPrompt()).not.toContain(String(value));
  }
  // What the rows mark as private (a key, an attribute of a span, a key of a tool) is never sent.
  expect(model.systemPrompt()).not.toContain('MUST NOT BE SENT');
  expect(model.userPrompt()).not.toContain('MUST NOT BE SENT');
  // A value that looks like a placeholder or a closing tag stays data: the prompt is the template
  // with each value in its slot, in one pass.
  const texts = Object.fromEntries(declared.map((field) => [field, textOf(field, row, declared)]));
  expect(row.user).toBe(
    template.user.replace(/\{\{(\w+)\}\}/g, (_, name: string) => texts[name] ?? ''),
  );
}

/**
 * The pairwise row: the judge sends the system prompt of the row in both calls and the user prompt
 * of each call, the baseline as response A first. The user prompts are also derived here from the
 * template, one pass of replacement, so that the generator is not the only witness.
 */
async function expectPairwisePrompt(row: PairwiseRow) {
  const model = fakeModel([
    JSON.stringify({ reason: 'r', label: 'B' }),
    JSON.stringify({ reason: 'r', label: 'A' }),
  ]);
  const judge = pairwiseJudge({ model, rubric: row.rubric });
  const score = await judge.score({
    evalCase: aCase('case', 'input'),
    output: row.evidence,
    ctx: fakeContext(),
  });
  expect(judge.version).toBe(`${row.id}@${row.version}:reply`);
  expect(row.choices).toEqual(preferenceV1.choices);
  const { request, baseline, candidate } = row.evidence;
  const derived = [
    [baseline, candidate],
    [candidate, baseline],
  ].map(([responseA, responseB]) => {
    const texts: Record<string, string | undefined> = { request, responseA, responseB };
    return preferenceV1.user.replace(/\{\{(\w+)\}\}/g, (_, name: string) => texts[name] ?? '');
  });
  expect(row.users).toEqual(derived);
  expect(model.requests.map(({ messages }) => messages.map(({ content }) => content))).toEqual(
    row.users.map((user) => [row.system, user]),
  );
  expect(promptHashOf(score)).toBe(row.promptHash);
  for (const sent of model.requests) {
    expect(sent.jsonSchema).toEqual({ name: row.id, schema: row.schema });
    expect(sent).not.toHaveProperty('temperature');
    expect(JSON.stringify(sent.messages)).not.toContain(row.evidence.private);
  }
}

function genericReply(row: GenericRow): string {
  if (row.match) return JSON.stringify({ reason: 'r', matches: [] });
  if (row.kind === 'classifier') {
    return JSON.stringify({ reason: 'r', label: Object.keys(row.choices ?? {})[0] });
  }
  return JSON.stringify({ reason: 'r', pass: true });
}

describe('shared assembled prompts', () => {
  it.each(cases)('$id $kind version $version', async (row) => {
    if (row.kind === 'metric') {
      await expectMetricPrompt(row);
      return;
    }
    if (row.kind === 'pairwise') {
      await expectPairwisePrompt(row);
      return;
    }
    const model = fakeModel([genericReply(row)]);
    const template = shippedTemplates().find(
      (item) => item.id === (row.id ?? row.kind) && item.version === row.version,
    );
    const common = {
      model,
      rubric: row.rubric,
      ...(row.context !== null && { context: () => row.context as string }),
      ...(template && !row.match && { template }),
    };
    const makeJudge = () => {
      if (row.kind === 'trajectory') return trajectoryJudge(common);
      if (row.kind === 'classifier')
        return classifierJudge({ ...common, choices: row.choices ?? {}, match: row.match });
      return rubricJudge(common);
    };
    const judge = makeJudge();
    const score = await judge.score({
      evalCase: aCase('case', row.input, row.expected),
      output: row.output,
      ctx: fakeContext(),
      ...(row.spans && { spans: row.spans }),
    });
    expect(judge.version).toBe(`${row.id ?? row.kind}@${row.version}:reply`);
    expect(model.systemPrompt()).toBe(row.system);
    expect(model.userPrompt()).toBe(row.user);
    expect(promptHashOf(score)).toBe(row.promptHash);
    expectSchemaAndPrivacy(row, model);
    if (row.untrustedClosingTag) {
      const guard = /A literal placeholder.*?end of the part\./.exec(
        faithfulnessV1.template.system,
      );
      expect(guard).not.toBeNull();
      expect(model.systemPrompt()).toContain(guard?.[0]);
    }
    if (row.transcript) expect(model.userPrompt()).toContain(row.transcript);
  });
});

it('has a prompt row for each metric template and the pairwise template of spec, and none for another', () => {
  const specDir = new URL('../../../spec/judge-templates/', import.meta.url);
  const templates = readdirSync(specDir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(new URL(file, specDir), 'utf8')) as JudgeTemplate)
    .filter((item) => item.evidence !== undefined)
    .map(({ id, version }) => `${id}@${version}`);
  const rows = cases.flatMap((row) =>
    row.kind === 'metric' || row.kind === 'pairwise' ? [`${row.id}@${row.version}`] : [],
  );
  expect(rows.sort()).toEqual(templates.sort());
});
