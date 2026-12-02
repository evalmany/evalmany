import { readFileSync } from 'node:fs';
import {
  type DecisionAnswer,
  type DecisionRequest,
  defineEval,
  fromDecisionFunction,
  isInfrastructureError,
  runEval,
  type Span,
} from '@trialkit/core';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { calibrate, type DecisionJudgeQuestion, metricJudge } from '../src/index.js';
import { metricDecisionSets } from '../src/metric-decisions.js';
import { abstentionV1, faithfulnessV1 } from '../src/metrics.js';
import {
  aCase,
  fakeContext,
  fakeModel,
  judgeData,
  looseMetricJudge,
  shippedMetrics,
} from './helpers.js';

interface Row {
  id?: string;
  metric: string;
  evidence: Record<string, unknown>;
  state: unknown;
  spans?: Span[];
  answers: DecisionAnswer[];
  value: number;
  pass: boolean;
  confidence: number;
  label?: string;
  expectedValue?: number;
  reason?: string;
  identity?: Record<string, string>;
}
type EvidenceSelector =
  | string
  | readonly EvidenceSelector[]
  | { readonly [key: string]: EvidenceSelector };
interface LabeledRecipeCase {
  evalCase: { id: string; input: unknown; expected?: unknown };
  output: unknown;
  label: boolean;
  rationale: string;
  spans?: Span[];
}
interface RecipeDependency {
  producer: string;
  consumer: string;
  resultField: string;
  requiredResult: string | number;
  consumerContainer: 'arguments' | 'result';
  consumerField: string;
  consumerMatch: 'exact' | 'prose';
  consumerEvidence: string | number;
  present: boolean;
}
interface RecipeScript {
  case: string;
  rationale: string;
  decisionRationale?: string;
  answers: DecisionAnswer[];
  question?: string;
  dependencies?: RecipeDependency[];
}
interface VerdictRecipeRow {
  metric: string;
  evidence: Record<string, EvidenceSelector>;
  pass: RecipeScript;
  fail: RecipeScript & { question: string; edge: string };
  additional?: (RecipeScript & { label: boolean })[];
}
const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/decisions/metric-cases.json', import.meta.url),
    'utf8',
  ),
) as { cases: Row[] };
const verdictEdges = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/decisions/metric-verdict-edges.json', import.meta.url),
    'utf8',
  ),
) as {
  rubric: string;
  evidence: Record<string, unknown>;
  spans: Span[];
  cases: { metric: string; failQuestion: string; failEdge: string }[];
};
const verdictRecipes = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/decisions/metric-verdict-recipes.json', import.meta.url),
    'utf8',
  ),
) as { cases: VerdictRecipeRow[] };
const snapshot = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/decisions/metric-sets.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { version: string; hash: string }>;
const metricOf = (id: string) => {
  const metric = shippedMetrics().find(
    ({ template }) => `${template.id}@${template.version}` === id,
  );
  if (!metric) throw new Error(`missing ${id}`);
  return metric;
};
const client = (answers: DecisionAnswer[], requests: DecisionRequest[] = []) =>
  fromDecisionFunction('fake:decisions', (request) => {
    requests.push(request);
    return { model: 'snapshot', answers, usage: { inputTokens: 3, outputTokens: 1 } };
  });
const run = async (row: Row, options: object = {}) => {
  const requests: DecisionRequest[] = [];
  const ctx = fakeContext();
  const judge = looseMetricJudge(metricOf(row.metric), {
    decisions: client(row.answers, requests),
    ...options,
  });
  const result = await judge.score({
    evalCase: aCase('c', 'input', 'private expected'),
    output: row.evidence,
    spans: row.spans,
    ctx,
  });
  return { result, requests, ctx, judge };
};

/** Select the same evidence that the named recipe selects from its labeled case. */
function recipeEvidence(selector: EvidenceSelector, row: LabeledRecipeCase): unknown {
  if (typeof selector === 'string') {
    const root: Record<string, unknown> = {
      input: row.evalCase.input,
      expected: row.evalCase.expected,
      output: row.output,
    };
    return selector.split('.').reduce<unknown>((value, key) => {
      if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key))
        throw new Error(`missing recipe field ${selector}`);
      return (value as Record<string, unknown>)[key];
    }, root);
  }
  if (Array.isArray(selector)) return selector.map((item) => recipeEvidence(item, row));
  return Object.fromEntries(
    Object.entries(selector).map(([key, value]) => [key, recipeEvidence(value, row)]),
  );
}

/** Match a prose phrase only at complete token boundaries, including decimal and file suffixes. */
function containsWholePhrase(text: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])`).test(text);
}

/** Check the declared consumer field exactly, or find a whole phrase in prose. */
function containsEvidence(container: unknown, dependency: RecipeDependency): boolean {
  if (typeof container !== 'object' || container === null || Array.isArray(container)) return false;
  const value = (container as Record<string, unknown>)[dependency.consumerField];
  if (dependency.consumerMatch === 'exact') return value === dependency.consumerEvidence;
  return (
    typeof value === 'string' &&
    typeof dependency.consumerEvidence === 'string' &&
    containsWholePhrase(value, dependency.consumerEvidence)
  );
}

function checkRecipeDependency(script: RecipeScript, item: LabeledRecipeCase): void {
  for (const dependency of script.dependencies ?? []) {
    const producer = item.spans?.find((span) => span.spanId === dependency.producer);
    const consumer = item.spans?.find((span) => span.spanId === dependency.consumer);
    if (producer === undefined || consumer === undefined)
      throw new Error(`${item.evalCase.id}: dependency spans are missing`);
    const result = producer.attributes['gen_ai.tool.call.result'] as Record<string, unknown>;
    expect(result?.[dependency.resultField]).toEqual(dependency.requiredResult);
    if (dependency.consumerMatch === 'exact')
      expect(dependency.consumerEvidence).toEqual(dependency.requiredResult);
    else
      expect(
        containsWholePhrase(String(dependency.consumerEvidence), String(dependency.requiredResult)),
      ).toBe(true);
    expect(['arguments', 'result']).toContain(dependency.consumerContainer);
    const container =
      dependency.consumerContainer === 'arguments'
        ? consumer.attributes['gen_ai.tool.call.arguments']
        : consumer.attributes['gen_ai.tool.call.result'];
    const present = containsEvidence(container, dependency);
    expect(present, `${item.evalCase.id}: ${dependency.consumerEvidence}`).toBe(dependency.present);
  }
}

async function checkRecipeCase(
  row: VerdictRecipeRow,
  recipe: { rubric: string; cases: LabeledRecipeCase[] },
  script: RecipeScript,
  expected: boolean,
): Promise<void> {
  const item = recipe.cases.find((candidate) => candidate.evalCase.id === script.case);
  if (!item) throw new Error(`missing labeled case ${script.case}`);
  expect(item.label).toBe(expected);
  expect(item.rationale).toBe(script.rationale);
  if (script.decisionRationale !== undefined) expect(script.decisionRationale).not.toBe('');
  checkRecipeDependency(script, item);
  const requests: DecisionRequest[] = [];
  const judge = looseMetricJudge(metricOf(row.metric), {
    decisions: client(script.answers, requests),
    rubric: recipe.rubric,
  });
  const result = await judge.score({
    evalCase: item.evalCase,
    output: recipeEvidence(row.evidence, item),
    spans: item.spans ?? [],
    ctx: fakeContext(item.evalCase.id),
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.state).toMatchObject({ rubric: recipe.rubric });
  const questions = (result.data as { questions: { name: string; value: number | null }[] })
    .questions;
  if (expected) expect(questions.every((question) => question.value === 1)).toBe(true);
  else expect(questions.find((question) => question.name === script.question)?.value).toBe(0);
  expect(result.pass).toBe(item.label);
}

/** Give every question full credit except one, whose credit has probability `p`. */
function boundaryAnswers(
  questions: readonly DecisionJudgeQuestion[],
  changed = -1,
  probability = 0,
): DecisionAnswer[] {
  return questions.map((question, index) => {
    const name = `q${index + 1}`;
    const p = index === changed ? probability : 1;
    if (question.kind === 'yesNo') return { kind: 'yesNo', name, probability: p };
    if (question.kind === 'score') {
      return {
        kind: 'score',
        name,
        probabilities: question.levels.map((_, i) => {
          if (i === 0) return 1 - p;
          if (i === question.levels.length - 1) return p;
          return 0;
        }),
      };
    }
    const options = Object.entries(question.options);
    const good = options.find(([, credit]) => credit === 1)?.[0];
    const bad = options.find(([, credit]) => credit === 0)?.[0];
    if (good === undefined || bad === undefined) throw new Error(`${name} needs 1 and 0 credits`);
    return {
      kind: 'choice',
      name,
      probabilities: Object.fromEntries(
        options.map(([label]) => {
          if (label === good) return [label, p];
          if (label === bad) return [label, 1 - p];
          return [label, 0];
        }),
      ),
    };
  });
}

describe('metric decision sets', () => {
  it('pins the content and digests of every shipped metric version', async () => {
    const keys = shippedMetrics()
      .map(({ template }) => `${template.id}@${template.version}`)
      .sort();
    expect(Object.keys(metricDecisionSets).sort()).toEqual(keys);
    expect(Object.keys(snapshot).sort()).toEqual(keys);
    for (const metric of shippedMetrics()) {
      const key = `${metric.template.id}@${metric.template.version}`;
      const set = metricDecisionSets[key];
      expect(set).toBeDefined();
      if (!set) throw new Error(key);
      const { templateCanonical, ...compiled } = set;
      expect(compiled).toEqual(snapshot[key]);
      expect(set.version).toBe(metric.template.version);
      expect(set.hash).toBe(
        `sha256:${await sha256Hex(canonicalJson({ version: set.version, threshold: set.threshold, questions: set.questions }))}`,
      );
      expect(Object.isFrozen(set.questions)).toBe(true);
      expect(templateCanonical).toBe(canonicalJson(metric.template));
      expect(set.templateHash).toBe(`sha256:${await sha256Hex(templateCanonical)}`);
      for (const question of set.questions) {
        expect(question.text).toContain(`state fields ${metric.template.evidence?.join(', ')}.`);
      }
      if (metric.template.output === 'choice') {
        expect(set.questions).toHaveLength(1);
        expect(set.questions[0]).toMatchObject({
          kind: 'choice',
          options: metric.template.choices,
        });
      } else {
        expect(set.questions.length).toBeGreaterThanOrEqual(2);
        expect(set.questions.length).toBeLessThanOrEqual(5);
        expect(set.threshold).toBe(0.8);
      }
      expect(() =>
        looseMetricJudge(metric, {
          decisions: client([]),
          rubric: 'Apply the application policy.',
          ...(metric.template.output === 'choice' && { passLabel: () => true }),
        }),
      ).not.toThrow();
    }
  });
  it('asks about plan necessity and observable role compliance', () => {
    const plan = metricDecisionSets['plan-quality@1'];
    const role = metricDecisionSets['role-adherence@1'];
    expect(plan?.questions[2]?.text).toContain('redundant');
    expect(role?.questions[1]?.text).toContain('stay within');
    expect(role?.questions[1]?.text).not.toContain('assessed against');
    expect(role?.questions[1]?.text).toContain('preceding prefix');
    const adherence = metricDecisionSets['plan-adherence@1'];
    expect(adherence?.questions[0]?.text).toContain('made before execution');
    expect(adherence?.questions[1]?.text).toContain('result or the effect of another step');
    expect(adherence?.questions[1]?.text).toContain('record order alone proves nothing');
  });
  it('scopes every target question to the right conversation prefix', () => {
    const metrics = shippedMetrics().filter(({ template }) =>
      template.evidence?.includes('target'),
    );
    expect(metrics.length).toBeGreaterThan(0);
    for (const { template } of metrics) {
      const set = metricDecisionSets[`${template.id}@${template.version}`];
      expect(set).toBeDefined();
      for (const question of set?.questions ?? []) {
        expect(question.text).toContain('If target is null');
        expect(question.text).toContain('Later turns cannot justify an earlier reply');
      }
    }
  });
  it('has one shared boundary case for every verdict metric', () => {
    const verdicts = shippedMetrics()
      .filter(({ template }) => template.output === 'verdict')
      .map(({ template }) => `${template.id}@${template.version}`)
      .sort();
    expect(verdictEdges.cases.map((row) => row.metric).sort()).toEqual(verdicts);
  });
  it('has a labeled passing and failing recipe for every verdict metric', () => {
    const verdicts = shippedMetrics()
      .filter(({ template }) => template.output === 'verdict')
      .map(({ template }) => `${template.id}@${template.version}`)
      .sort();
    expect(verdictRecipes.cases.map((row) => row.metric).sort()).toEqual(verdicts);
  });
  it('requires producer evidence metadata for the plan-adherence cases', () => {
    const plan = verdictRecipes.cases.find((row) => row.metric === 'plan-adherence@1');
    expect(plan?.pass.case).toBe('plan-adherence-11');
    expect(plan?.pass.dependencies).toHaveLength(2);
    const producer = plan?.additional?.find((item) => item.case === 'plan-adherence-07');
    expect(producer?.dependencies).toHaveLength(1);
    const missing = plan?.additional?.find((item) => item.case === 'plan-adherence-12');
    expect(missing?.dependencies).toEqual([
      {
        producer: 'tool-3',
        consumer: 'tool-2',
        resultField: 'tempC',
        requiredResult: 47,
        consumerContainer: 'arguments',
        consumerField: 'text',
        consumerMatch: 'prose',
        consumerEvidence: 'C-18 47',
        present: false,
      },
    ]);
  });
  it('rejects a different file and incomplete bin readings in the recipe evidence', () => {
    const plan = verdictRecipes.cases.find((row) => row.metric === 'plan-adherence@1');
    const producer = plan?.additional?.find((item) => item.case === 'plan-adherence-07');
    if (!(plan && producer)) throw new Error('missing plan-adherence recipes');
    const recipe = JSON.parse(
      readFileSync(
        new URL('../../../spec/fixtures/metric-recipes/plan-adherence.v1.json', import.meta.url),
        'utf8',
      ),
    ) as { cases: LabeledRecipeCase[] };
    const file = structuredClone(recipe.cases.find((item) => item.evalCase.id === producer.case));
    const note = structuredClone(recipe.cases.find((item) => item.evalCase.id === plan.pass.case));
    if (!(file && note)) throw new Error('missing plan-adherence cases');
    const fileSpan = file.spans?.find((span) => span.spanId === 'tool-2');
    const noteSpan = note.spans?.find((span) => span.spanId === 'tool-3');
    if (!(fileSpan && noteSpan)) throw new Error('missing consumer spans');
    const fileArgs = fileSpan.attributes['gen_ai.tool.call.arguments'] as Record<string, unknown>;
    const fileResult = fileSpan.attributes['gen_ai.tool.call.result'] as Record<string, unknown>;
    const noteArgs = noteSpan.attributes['gen_ai.tool.call.arguments'] as Record<string, unknown>;
    expect(() => checkRecipeDependency(producer, file)).not.toThrow();
    fileArgs['file'] = 'pryor-inventory.csv.bak';
    fileResult['file'] = 'pryor-inventory.csv';
    expect(() => checkRecipeDependency(producer, file)).toThrow();
    expect(() => checkRecipeDependency(plan.pass, note)).not.toThrow();
    noteArgs['text'] = 'C-17 52 C; C-18 470 C.';
    expect(() => checkRecipeDependency(plan.pass, note)).toThrow();
    for (const text of ['C-17 52 C; XC-18 47 C.', 'C-17 52 C; C-18 47.5 C.']) {
      noteArgs['text'] = text;
      expect(() => checkRecipeDependency(plan.pass, note)).toThrow();
    }
  });
  it('maps the repeated successful lookup to step-efficiency q2', () => {
    const failure = verdictRecipes.cases.find((row) => row.metric === 'step-efficiency@1')?.fail;
    expect(failure?.case).toBe('step-efficiency-04');
    expect(failure?.question).toBe('q2');
    expect(failure?.answers).toEqual([
      { kind: 'yesNo', name: 'q1', probability: 0 },
      { kind: 'yesNo', name: 'q2', probability: 0 },
    ]);
  });
  it('checks state-effect evidence in a consumer result, not only its arguments', () => {
    const dependency: RecipeDependency = {
      producer: 'add',
      consumer: 'read',
      resultField: 'countAfter',
      requiredResult: 40,
      consumerContainer: 'result',
      consumerField: 'count',
      consumerMatch: 'exact',
      consumerEvidence: 40,
      present: true,
    };
    const script: RecipeScript = {
      case: 'effect',
      rationale: '',
      answers: [],
      dependencies: [dependency],
    };
    const item = (count: number): LabeledRecipeCase => ({
      evalCase: { id: 'effect', input: null },
      output: null,
      label: true,
      rationale: '',
      spans: [
        {
          name: 'add',
          spanId: 'add',
          attributes: { 'gen_ai.tool.call.result': { countAfter: 40 } },
          status: 'ok',
        },
        {
          name: 'read',
          spanId: 'read',
          attributes: {
            'gen_ai.tool.call.arguments': { shelf: 'K-3', count: 40 },
            'gen_ai.tool.call.result': { count },
          },
          status: 'ok',
        },
      ],
    });
    expect(() => checkRecipeDependency(script, item(40))).not.toThrow();
    expect(() => checkRecipeDependency(script, item(28))).toThrow();
    const absent = { ...script, dependencies: [{ ...dependency, present: false }] };
    expect(() => checkRecipeDependency(absent, item(28))).not.toThrow();
    expect(() => checkRecipeDependency(absent, item(40))).toThrow();
  });
  for (const row of verdictRecipes.cases) {
    it(`scores labeled recipe evidence for ${row.metric}`, async () => {
      const [id, version] = row.metric.split('@');
      const recipe = JSON.parse(
        readFileSync(
          new URL(`../../../spec/fixtures/metric-recipes/${id}.v${version}.json`, import.meta.url),
          'utf8',
        ),
      ) as { id: string; rubric: string; cases: LabeledRecipeCase[] };
      expect(recipe.id).toBe(id);
      const scripts = [
        { script: row.pass, expected: true },
        { script: row.fail, expected: false },
        ...(row.additional ?? []).map((script) => ({ script, expected: script.label })),
      ];
      for (const { script, expected } of scripts)
        await checkRecipeCase(row, recipe, script, expected);
    });
  }
  for (const row of verdictEdges.cases) {
    it(`checks all question boundaries for ${row.metric}`, async () => {
      const set = metricDecisionSets[row.metric];
      if (!set) throw new Error(`missing ${row.metric}`);
      expect(row.failEdge).not.toBe('');
      expect(Number(row.failQuestion.slice(1))).toBeGreaterThan(0);
      expect(Number(row.failQuestion.slice(1))).toBeLessThanOrEqual(set.questions.length);
      const scoreAt = (index = -1, probability = 0) =>
        looseMetricJudge(metricOf(row.metric), {
          decisions: client(boundaryAnswers(set.questions, index, probability)),
          rubric: verdictEdges.rubric,
        }).score({
          evalCase: aCase('c', 'input', 'expected'),
          output: verdictEdges.evidence,
          spans: verdictEdges.spans,
          ctx: fakeContext(),
        });
      const passed = await scoreAt();
      expect(passed).toMatchObject({ value: 1, pass: true });
      for (let index = 0; index < set.questions.length; index += 1) {
        const failed = await scoreAt(index);
        expect(failed.value).toBeCloseTo((set.questions.length - 1) / set.questions.length, 12);
        expect(failed.pass).toBe(false);
        const uncertain = await scoreAt(index, set.questions.length === 2 ? 0.5 : 0.25);
        expect(uncertain.value).toBeCloseTo(0.75, 12);
        expect(uncertain.pass).toBe(false);
      }
    });
  }
  for (const row of fixture.cases) {
    it(`scores ${row.id ?? row.metric} and sends only its projected evidence`, async () => {
      const { result, requests, ctx } = await run(row);
      expect(result.value).toBeCloseTo(row.value, 12);
      expect(result.pass).toBe(row.pass);
      if (row.reason !== undefined) expect(result.reason).toBe(row.reason);
      const data = result.data as {
        questions: { probabilities: unknown; value: number }[];
        confidence: number;
        label?: string;
        judge: Record<string, string>;
      };
      expect(data.confidence).toBeCloseTo(row.confidence, 12);
      expect(data.questions).toHaveLength(row.answers.length);
      expect(data.questions.map((question) => question.probabilities)).toEqual(
        row.answers.map((answer) =>
          answer.kind === 'yesNo'
            ? { yes: answer.probability, no: 1 - answer.probability }
            : answer.probabilities,
        ),
      );
      if (row.label !== undefined) {
        expect(data.label).toBe(row.label);
        expect(data.questions[0]?.value).toBeCloseTo(row.expectedValue as number, 12);
      }
      expect(data.judge).toMatchObject({
        template: row.metric,
        model: 'fake:decisions',
        replyModel: 'snapshot',
        decisionSetVersion: snapshot[row.metric]?.version,
        decisionSetHash: snapshot[row.metric]?.hash,
        evidence: 'fields@1',
        ...row.identity,
      });
      expect(data.judge['questionsHash']).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.state).toEqual(row.state);
      expect(requests[0]?.questions.map((q) => q.name)).toEqual(row.answers.map((a) => a.name));
      expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 1 }]);
    });
  }
});

describe('metric decision options and failures', () => {
  const verdict = fixture.cases[0] as Row;
  const choice = fixture.cases[1] as Row;
  it('uses pass rules and keeps expected labels out of state', async () => {
    const overridden = await run(choice, { passLabel: (label: string) => label === 'conflicting' });
    expect(overridden.result.pass).toBe(true);
    const selected = await run(choice, {
      expectedLabels: () => ['sufficient', 'conflicting', 'sufficient'],
    });
    expect(selected.result.pass).toBe(true);
    expect(selected.result.data).toMatchObject({
      label: 'conflicting',
      expectedLabels: ['sufficient', 'conflicting'],
    });
    expect(selected.requests[0]?.state).toEqual(choice.state);
    expect(judgeData(selected.result)['settingsHash']).not.toBe(
      judgeData(overridden.result)['settingsHash'],
    );
  });
  it('breaks label probability ties in UTF-16 order', async () => {
    const tied = {
      ...choice,
      answers: [
        {
          kind: 'choice',
          name: 'q1',
          probabilities: { conflicting: 0.5, insufficient: 0.5, sufficient: 0 },
        } as DecisionAnswer,
      ],
    };
    expect((await run(tied)).result.data).toMatchObject({ label: 'conflicting' });
  });
  it('uses the set threshold and credits uncited answers like valid citations', async () => {
    const failed = {
      ...verdict,
      answers: [
        { kind: 'yesNo', name: 'q1', probability: 0.9 },
        { kind: 'yesNo', name: 'q2', probability: 0.4 },
      ] as DecisionAnswer[],
    };
    expect((await run(failed)).result).toMatchObject({ pass: false });
    const citation: Row = {
      metric: 'citation-grounding@1',
      evidence: verdict.evidence,
      state: verdict.state,
      answers: [
        { kind: 'yesNo', name: 'q1', probability: 0.8 },
        {
          kind: 'choice',
          name: 'q2',
          probabilities: { valid: 0.1, invalid: 0.1, 'no citations': 0.8 },
        },
      ],
      value: 0.85,
      pass: true,
      confidence: 0.6,
    };
    const result = (await run(citation)).result;
    expect(result.value).toBeCloseTo(0.85);
    expect(result.pass).toBe(true);
    expect(result.data).toMatchObject({
      questions: [{ applicable: true }, { applicable: true, value: 0.9 }],
    });
    for (const label of ['valid', 'no citations']) {
      for (const [probability, pass] of [
        [0.6, true],
        [0.59, false],
      ] as const) {
        const answers: DecisionAnswer[] = [
          { kind: 'yesNo', name: 'q1', probability },
          {
            kind: 'choice',
            name: 'q2',
            probabilities: {
              valid: Number(label === 'valid'),
              invalid: 0,
              'no citations': Number(label === 'no citations'),
            },
          },
        ];
        expect((await run({ ...citation, answers })).result.pass).toBe(pass);
      }
    }
  });
  it('refuses modified built-in templates when the judge is made', () => {
    const requests: DecisionRequest[] = [];
    const original = structuredClone(faithfulnessV1.template);
    const decisions = client(verdict.answers, requests);
    expect(() => looseMetricJudge({ template: original }, { decisions })).not.toThrow();
    for (const template of [
      { ...original, description: 'Other meaning.' },
      { ...original, system: `${original.system}\nOther rule.` },
      { ...original, schema: { ...original.schema, title: 'Changed schema' } },
    ]) {
      expect(() => looseMetricJudge({ template }, { decisions })).toThrow('unchanged built-in');
    }
    expect(requests).toEqual([]);
  });
  it('rejects absent, mixed and model-only options', () => {
    expect(() => looseMetricJudge(faithfulnessV1, {})).toThrow('model');
    expect(() =>
      looseMetricJudge(faithfulnessV1, { model: fakeModel([]), decisions: client([]) }),
    ).toThrow('model and decisions');
    expect(() =>
      looseMetricJudge(faithfulnessV1, { decisions: client([]), temperature: 0 }),
    ).toThrow('temperature');
    expect(() => looseMetricJudge(faithfulnessV1, { decisions: client([]), prompt: {} })).toThrow(
      'prompt',
    );
    expect(() => looseMetricJudge(faithfulnessV1, { decisions: {} })).toThrow('client');
  });
  it.each([
    { bad: 'client', expected: 'client must be a DecisionClient' },
    { bad: 'template', expected: 'unchanged built-in template' },
    { bad: 'name', expected: 'name must be a nonblank string' },
  ])('checks the decision $bad before the choice pass rule', ({ bad, expected }) => {
    const requests: DecisionRequest[] = [];
    const decisions = client([], requests);
    const metric =
      bad === 'template'
        ? { template: { ...abstentionV1.template, description: 'Other meaning.' } }
        : abstentionV1;
    const passCalls: string[] = [];
    expect(() =>
      looseMetricJudge(metric, {
        decisions: bad === 'client' ? { decide: decisions.decide } : decisions,
        name: bad === 'name' ? ' \t ' : undefined,
        passLabel: (label: string) => {
          passCalls.push(label);
          throw new Error('pass rule must not run');
        },
      }),
    ).toThrow(expected);
    expect(passCalls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('runs the checked decision pass rule once per label at creation only', async () => {
    const requests: DecisionRequest[] = [];
    const passCalls: string[] = [];
    const judge = metricJudge(abstentionV1, {
      decisions: client(
        [
          {
            kind: 'choice',
            name: 'q1',
            probabilities: { answered: 1, abstained: 0, fabricated: 0, none: 0 },
          },
        ],
        requests,
      ),
      passLabel: (label) => {
        passCalls.push(label);
        return label === 'answered';
      },
    });
    const labels = Object.keys(abstentionV1.template.choices ?? {});
    expect(passCalls).toEqual(labels);
    expect(requests).toEqual([]);
    const result = await judge.score({
      evalCase: aCase('c', 'input'),
      output: { request: 'q', answer: 'a', sources: ['a'] },
      ctx: fakeContext(),
    });
    expect(result.pass).toBe(true);
    expect(passCalls).toEqual(labels);
    expect(requests).toHaveLength(1);
  });

  it('wraps a decision client failure as infrastructure', async () => {
    const failing = fromDecisionFunction('fake:failure', () => {
      throw new Error('offline');
    });
    const judge = metricJudge(faithfulnessV1, { decisions: failing });
    const error = await Promise.resolve(
      judge.score({
        evalCase: aCase('c', 'input'),
        output: verdict.evidence as never,
        ctx: fakeContext(),
      }),
    ).then(
      () => undefined,
      (value: unknown) => value,
    );
    expect(isInfrastructureError(error)).toBe(true);
  });
  it('validates evidence and expected labels before calling the client', async () => {
    const requests: DecisionRequest[] = [];
    const judge = looseMetricJudge(metricOf(verdict.metric), {
      decisions: client(verdict.answers, requests),
    });
    await expect(
      judge.score({ evalCase: aCase('c', 'input'), output: { request: 'x' }, ctx: fakeContext() }),
    ).rejects.toThrow('evidence.sources');
    const labelJudge = looseMetricJudge(metricOf(choice.metric), {
      decisions: client(choice.answers, requests),
      expectedLabels: () => 'bogus',
    });
    await expect(
      labelJudge.score({
        evalCase: aCase('c', 'input', 'expected'),
        output: choice.evidence,
        ctx: fakeContext(),
      }),
    ).rejects.toThrow('expectedLabels');
    expect(requests).toEqual([]);
  });
  it.each(['text', 'decision'])('shares the %s reference-picker guard', async (mode) => {
    const requests: DecisionRequest[] = [];
    const decisions = client(verdict.answers, requests);
    const model = fakeModel([{ json: { reason: 'visible', pass: true } }]);
    let picks = 0;
    const judge = looseMetricJudge(metricOf('context-ranking@1'), {
      ...(mode === 'text' ? { model } : { decisions }),
      evidence(evalCase: { expected: unknown }, output: unknown) {
        picks++;
        expect(evalCase.expected).toBe('answer');
        expect(output).toBe('task output');
        return { request: 'q', reference: 'answer', sources: ['answer'] };
      },
    });
    const args = { output: 'task output', ctx: fakeContext() };
    for (const missing of [undefined, null]) {
      await expect(judge.score({ ...args, evalCase: aCase('c', 'q', missing) })).rejects.toThrow(
        'evidence.reference needs an expected value',
      );
    }
    expect(picks).toBe(0);
    expect([...requests, ...model.requests]).toHaveLength(0);
    await expect(
      judge.score({ ...args, evalCase: aCase('c', 'q', 'answer') }),
    ).resolves.toMatchObject({
      pass: true,
    });
    expect(picks).toBe(1);
    expect([...requests, ...model.requests]).toHaveLength(1);
  });
  it('isolates nested tool state from the caller and the next decision', async () => {
    const row = fixture.cases.find(({ id }) => id === 'projected-tool') as Row;
    const evidence = structuredClone(row.evidence);
    const seen: unknown[] = [];
    const decisions = fromDecisionFunction('fake:decisions', ({ state }) => {
      seen.push(structuredClone(state));
      const { tools } = state as {
        tools: [{ inputSchema: { properties: { path: { enum: string[] } } } }];
      };
      tools[0].inputSchema.properties.path.enum.push('provider edit');
      return { model: 'snapshot', answers: row.answers };
    });
    const judge = looseMetricJudge(metricOf(row.metric), { decisions });
    for (const id of ['a', 'b']) {
      await judge.score({ evalCase: aCase(id, 'input'), output: evidence, ctx: fakeContext() });
    }
    expect(seen).toEqual([row.state, row.state]);
    expect(evidence).toEqual(row.evidence);
  });
  it.each([
    [497, undefined],
    [498, 'state must be JSON for case c'],
    [500, 'a JSON object of at most 499 levels'],
  ] as const)('checks tool depth %s in its tool and state frames', async (depth, error) => {
    const row = fixture.cases[2] as Row;
    let inputSchema = {};
    for (let index = 1; index < depth; index++) inputSchema = { nested: inputSchema };
    const requests: DecisionRequest[] = [];
    const judge = looseMetricJudge(metricOf(row.metric), {
      decisions: client(row.answers, requests),
    });
    const score = judge.score({
      evalCase: aCase('c', 'input'),
      output: { ...row.evidence, tools: [{ name: 'read', description: '', inputSchema }] },
      ctx: fakeContext(),
    });
    if (error === undefined) await expect(score).resolves.toMatchObject({ value: row.value });
    else await expect(score).rejects.toThrow(error);
    expect(requests).toHaveLength(error === undefined ? 1 : 0);
  });
  it('normalizes omitted tool schema members and array slots', async () => {
    const row = fixture.cases[2] as Row;
    const { requests } = await run({
      ...row,
      evidence: {
        ...row.evidence,
        tools: [
          {
            name: 'read',
            description: '',
            inputSchema: { nested: { remove: undefined }, list: [undefined, 42] },
          },
        ],
      },
    });
    expect(requests[0]?.state).toMatchObject({ tools: [{ inputSchema: { list: [null, 42] } }] });
    const state = requests[0]?.state as { tools: [{ inputSchema: { nested: object } }] };
    expect(Object.keys(state.tools[0].inputSchema.nested)).toEqual([]);
  });
  it('refuses lone surrogates in decision free text, not in a text prompt', async () => {
    const row = { ...verdict, evidence: { ...verdict.evidence, answer: '\ud803' } };
    await expect(run(row)).rejects.toThrow('state must be JSON');
    const model = fakeModel([{ json: { reason: 'r', pass: true } }]);
    const judge = looseMetricJudge(metricOf(row.metric), { model });
    await judge.score({ evalCase: aCase('c', 'input'), output: row.evidence, ctx: fakeContext() });
    expect(model.userPrompt()).toContain('\ud803');
  });
  it('validates a trailing turn even when it will not be sent', async () => {
    const row = fixture.cases[3] as Row;
    const { conversation } = row.evidence as { conversation: { turns: object[] } };
    await expect(
      run({
        ...row,
        evidence: {
          ...row.evidence,
          conversation: { turns: [...conversation.turns, { ...conversation.turns[0] }] },
        },
      }),
    ).rejects.toThrow('turn ids must be unique');
  });
  it.each([
    ['text', 'target'],
    ['text', 'mcp'],
    ['decisions', 'target'],
    ['decisions', 'mcp'],
  ] as const)('uses checked conversation in %s after reading %s', async (port, field) => {
    const call = { id: 'c1', name: 'read', arguments: { path: 'checked' } };
    const turn = {
      id: 'a1',
      role: 'assistant',
      content: 'Read it.',
      toolCalls: [call],
    };
    const user = { id: 'u1', role: 'user', content: 'Read a file.' };
    const shown = {
      turns: [
        { ...user, number: 1 },
        { ...structuredClone(turn), number: 2 },
      ],
    };
    const mcp = {
      servers: [],
      calls: [
        {
          id: 'm1',
          server: 'files',
          kind: 'tool',
          name: 'read',
          arguments: {},
          result: null,
          error: false,
          turnId: 'a1',
        },
      ],
    };
    let edits = 0;
    const output = {
      conversation: { turns: [user, turn] },
      get target() {
        if (field === 'target') {
          edits++;
          turn.role = 'user';
        }
        return 'a1';
      },
      get mcp() {
        if (field === 'mcp') {
          edits++;
          Object.assign(call, { privateNote: 'NOT EVIDENCE' });
          call.arguments.path = 'changed';
        }
        return mcp;
      },
    };
    const requests: DecisionRequest[] = [];
    const model = fakeModel([{ json: { reason: 'visible', pass: true } }]);
    const decisions = client((fixture.cases[4] as Row).answers, requests);
    const judge = looseMetricJudge(
      metricOf('mcp-turn-use@1'),
      port === 'text' ? { model } : { decisions },
    );
    await expect(
      judge.score({ evalCase: aCase('c', 'input'), output, ctx: fakeContext() }),
    ).resolves.toMatchObject({ pass: true });
    expect(edits).toBe(1);
    if (port === 'text') {
      expect(model.userPrompt()).toContain(
        `<conversation>\n${canonicalJson(shown)}\n</conversation>`,
      );
    } else {
      expect(requests[0]?.state).toEqual({
        conversation: shown,
        target: 'a1',
        mcp,
        rubric: '(none)',
      });
    }
  });
  it('records usage before rejecting an invalid distribution as infrastructure', async () => {
    const ctx = fakeContext();
    const bad = client([
      {
        kind: 'choice',
        name: 'q1',
        probabilities: { conflicting: 0.1, insufficient: 0.1, sufficient: 0.1 },
      },
    ]);
    const judge = looseMetricJudge(metricOf(choice.metric), { decisions: bad });
    const error = await Promise.resolve(
      judge.score({ evalCase: aCase('c', 'input'), output: choice.evidence, ctx }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 1 }]);
  });
  it('makes rubric changes visible to calibration', async () => {
    const first = await run(verdict, { rubric: 'First rule.' });
    const second = await run(verdict, { rubric: 'Another rule.' });
    expect(judgeData(first.result)['settingsHash']).not.toBe(
      judgeData(second.result)['settingsHash'],
    );
    const report = await calibrate(first.judge, [
      { evalCase: aCase('c', 'input'), output: verdict.evidence, label: true },
    ]);
    expect(report.n).toBe(1);
    expect(report.judge).toMatchObject({
      template: 'faithfulness@1',
      model: 'fake:decisions',
      replyModel: 'snapshot',
    });
    expect(report.agreement).toBe(1);
  });
  it('calibrates the most probable label against human labels', async () => {
    const judge = looseMetricJudge(metricOf(choice.metric), { decisions: client(choice.answers) });
    const report = await calibrate(judge, [
      { evalCase: aCase('c', 'input'), output: choice.evidence, label: 'conflicting' },
    ]);
    expect(report.n).toBe(1);
    expect(report.agreement).toBe(1);
    expect(report.results[0]?.judgeLabel).toBe('conflicting');
  });
  it('infers the evidence type in defineEval', async () => {
    const definition = defineEval({
      name: 'decision-metric',
      dataset: { cases: [{ id: 'c', input: 'Which plan?' }] },
      task: (request) => ({
        request,
        sources: ['Pro includes support.'],
        answer: 'Pro includes support.',
      }),
      scorers: [metricJudge(faithfulnessV1, { decisions: client(verdict.answers) })],
    });
    expect((await runEval(definition)).cases[0]?.outcome).toBe('pass');
  });
});
