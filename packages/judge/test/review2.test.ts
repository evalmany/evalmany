import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  fromFunction,
  type ModelClient,
  runEval,
  type TokenUsage,
} from '@trialkit/core';
import { expect, it } from 'vitest';
import { type AnthropicClient, anthropicModel } from '../src/anthropic.js';
import {
  type CalibrationReport,
  calibrate,
  conversationDagJudge,
  type DagNode,
  dagJudge,
  pairwiseJudge,
  rubricJudge,
  rubricV1,
} from '../src/index.js';
import { type OpenaiChatClient, openaiModel } from '../src/openai.js';
import { aCase, fakeContext, fakeModel, judgeData } from './helpers.js';

const refusals = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/text-refusals.json', import.meta.url), 'utf8'),
) as {
  api: 'chat' | 'responses' | 'anthropic';
  body: Record<string, unknown>;
  usage: TokenUsage;
}[];
const binary: DagNode[] = [
  { id: 'q', kind: 'judgment', question: 'Correct?', edges: { true: 'yes', false: 'no' } },
  { id: 'yes', kind: 'verdict', score: 1 },
  { id: 'no', kind: 'verdict', score: 0 },
];
const run = (model: ModelClient, kind: 'rubric' | 'dag') =>
  runEval(
    defineEval({
      name: 'text boundary',
      dataset: { cases: [{ id: 'c', input: 'q' }] },
      task: () => 'a',
      scorers: [
        kind === 'dag'
          ? dagJudge({ model, graph: binary })
          : rubricJudge({ model, rubric: 'Correct.' }),
      ],
    }),
  );

const refusalCases = refusals.flatMap((row) =>
  (['rubric', 'dag'] as const).flatMap((kind) =>
    [true, false].map((metered) => ({ ...row, kind, metered })),
  ),
);
it.each(refusalCases)('retains $api $kind refusal usage (metered: $metered)', async (row) => {
  const { kind, metered } = row;
  const body = { ...row.body, usage: metered ? row.body['usage'] : undefined };
  const create = async () => body;
  const model =
    row.api === 'anthropic'
      ? anthropicModel({
          client: { messages: { create } } as unknown as AnthropicClient,
          model: 'm',
        })
      : openaiModel({
          client: {
            chat: { completions: { create } },
            responses: { create },
          } as unknown as OpenaiChatClient,
          model: 'm',
          api: row.api,
        });
  const result = await run(model, kind);
  const trial = result.cases[0]?.trials[0];
  expect(result.cases[0]?.outcome).toBe('error');
  expect(trial?.error?.name).toBe('InfrastructureError');
  expect(result.summary.usage.inputTokens).toBe(metered ? 17 : 0);
  expect(result.summary.usage.outputTokens).toBe(metered ? 3 : 0);
  expect(result.summary.usage.cost).toBe(metered ? row.usage.cost : undefined);
  if (metered) expect(trial?.usageBy?.scorers).toMatchObject(row.usage);
});

it('keeps returned DAG window and template descriptors detached from execution', async () => {
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const conversation = {
    turns: [
      { id: 'private', role: 'user', content: 'private first turn' },
      { id: 'selected', role: 'assistant', content: 'selected answer' },
    ],
  };
  const judge = conversationDagJudge({ model, graph: binary, window: { start: 2, end: 2 } });
  const args = { evalCase: aCase('c', 'q'), output: conversation, ctx: fakeContext() };
  const first = await judge.score(args);
  const identity = judgeData(first);
  const before = structuredClone(identity);
  // Direct score records have these documented identity fields.
  const window = identity['window'] as { start: number };
  const templates = identity['templates'] as { hash: string }[];
  try {
    window.start = 1;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
  try {
    const template = templates[0];
    if (template === undefined) throw new Error('missing DAG template');
    template.hash = 'edited';
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
  const second = await judge.score(args);
  expect(model.requests[1]?.messages).toEqual(model.requests[0]?.messages);
  expect(JSON.stringify(model.requests[1])).not.toContain('private first turn');
  expect(judgeData(second)).toEqual(before);
});

const calibrationLabels = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/calibration-labels.json', import.meta.url), 'utf8'),
) as {
  invalid: (boolean | string)[];
  mixed: { id: string; label: boolean | string; key: string }[];
};

it('validates every human calibration label before scoring', async () => {
  let calls = 0;
  const judge = {
    name: 'labels',
    version: '1',
    score: () => {
      calls += 1;
      return { value: 1, pass: true, data: { label: '1' } };
    },
  };
  for (const label of calibrationLabels.invalid) {
    await expect(
      calibrate(judge, [
        { evalCase: aCase('valid', 'q'), output: 'a', label: true },
        { evalCase: aCase('bad', 'q'), output: 'a', label },
      ]),
    ).rejects.toThrow(/calibrate:.*bad.*label.*boolean or string/);
    expect(calls).toBe(0);
  }
});

it('keeps boolean and string calibration labels distinct', async () => {
  const report = await calibrate(
    {
      name: 'labels',
      version: '1',
      score: ({ output }: { output: boolean | string }) => ({
        value: 1,
        pass: typeof output === 'boolean' ? output : true,
        data: { label: output },
      }),
    },
    calibrationLabels.mixed.map(({ id, label }) => ({
      evalCase: aCase(id, 'q'),
      output: label,
      label,
    })),
  );
  expect(report.n).toBe(4);
  expect(report.kappa).toBe(1);
  for (const { key } of calibrationLabels.mixed) expect(report.confusion[key]?.[key]).toBe(1);
  expect(report.agreement * report.n + report.disagreements.length).toBe(report.n);
});

it('starts no second pairwise call after cancellation, preserving its reason', async () => {
  for (const mode of ['direct', 'calibration']) {
    const controller = new AbortController();
    const reason = new Error('caller stop');
    let calls = 0;
    const model: ModelClient = {
      id: 'ignores:signal',
      async generate() {
        calls += 1;
        controller.abort(reason);
        return { text: '', model: 'snapshot', json: { label: 'tie', reason: 'same' } };
      },
    };
    const judge = pairwiseJudge({ model, rubric: 'Prefer correctness.' });
    const output = { request: 'q', baseline: 'a', candidate: 'b' };
    const pending =
      mode === 'direct'
        ? judge.score({
            evalCase: aCase('c', 'q'),
            output,
            ctx: { ...fakeContext(), signal: controller.signal },
          })
        : calibrate(judge, [{ evalCase: aCase('c', 'q'), output, label: 'tie' }], {
            signal: controller.signal,
          });
    await expect(pending).rejects.toBe(reason);
    expect(calls).toBe(1);
  }
});

it('classifies missing text envelopes as infrastructure without swallowing picker failures', async () => {
  for (const kind of ['rubric', 'dag'] as const) {
    const model = {
      id: 'missing:reply',
      async generate() {
        return null;
      },
    } as unknown as ModelClient;
    const result = await run(model, kind);
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
    const options = {
      model,
      output: () => {
        throw new Error('ordinary picker failure');
      },
    };
    const picked =
      kind === 'dag'
        ? dagJudge({ ...options, graph: binary })
        : rubricJudge({ ...options, rubric: 'Correct.' });
    const control = await runEval(
      defineEval({
        name: 'picker control',
        dataset: { cases: [aCase('c', 'q')] },
        task: () => 'a',
        scorers: [picked],
      }),
    );
    expect(control.cases[0]?.outcome).toBe('fail');
  }
});

it('preserves class-based delegate scores and reads each property once', async () => {
  const reads = { value: 0, pass: 0, reason: 0, data: 0 };
  class DelegateScore {
    get value() {
      reads.value += 1;
      return 0.9;
    }
    get pass() {
      reads.pass += 1;
      return true;
    }
    get reason() {
      reads.reason += 1;
      return 'yes';
    }
    get data() {
      reads.data += 1;
      return { evidence: 'kept' };
    }
  }
  const delegate = { name: 'delegate', version: '1', score: () => new DelegateScore() };
  for (const scorer of [
    delegate,
    dagJudge({
      model: fakeModel([]),
      graph: [{ id: 'v', kind: 'verdict', scorer: delegate }],
    }),
  ]) {
    for (const key of ['value', 'pass', 'reason', 'data'] as const) reads[key] = 0;
    const result = await runEval(
      defineEval({
        name: 'delegate',
        dataset: { cases: [aCase('c', 'q')] },
        task: () => 'a',
        scorers: [scorer],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    const score = result.cases[0]?.trials[0]?.scores[0];
    expect(score).toMatchObject({ value: 0.9, pass: true, reason: 'yes' });
    expect(reads).toEqual({ value: 1, pass: 1, reason: 1, data: 1 });
  }
});

const conversationJson = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/conversation-json.json', import.meta.url), 'utf8'),
) as { placements: string[]; invalid: string[] };

it.each(
  conversationJson.placements.flatMap((placement) =>
    conversationJson.invalid.map((kind) => ({ placement, kind })),
  ),
)('validates canonical JSON in $placement ($kind) before calling', async ({ placement, kind }) => {
  let value: unknown = '\ud800';
  if (kind === 'nan') value = Number.NaN;
  if (kind === 'infinity') value = Infinity;
  if (kind === 'cycle') {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    value = cycle;
  } else if (kind === 'depth') {
    value = null;
    for (let index = 0; index < 501; index += 1) value = [value];
  }
  const assistant = {
    id: 'a',
    role: 'assistant',
    content: 'a',
    availableTools: [
      {
        name: 'f',
        description: 'Read.',
        inputSchema: { minimum: placement === 'hiddenSchema' ? value : 0 },
      },
    ],
    toolCalls: [
      {
        id: 'c',
        name: 'f',
        arguments: { minimum: placement === 'displayedArguments' ? value : 0 },
      },
    ],
  };
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const judge = conversationDagJudge({ model, graph: binary });
  await expect(
    judge.score({
      evalCase: aCase('c', 'q'),
      output: { turns: [{ id: 'u', role: 'user', content: 'q' }, assistant] },
      ctx: fakeContext(),
    }),
  ).rejects.toBeInstanceOf(TypeError);
  expect(model.requests).toHaveLength(0);
});

it('snapshots custom schemas without freezing caller data or accepting client edits', async () => {
  const template = structuredClone(rubricV1);
  // This schema is a caller-owned copy of the documented verdict schema.
  const schema = template.schema as { properties: { pass: { type: string } }; required: string[] };
  const schemas: unknown[] = [];
  const model = fakeModel((request) => {
    schemas.push(structuredClone(request.jsonSchema?.schema));
    const supplied = request.jsonSchema?.schema as typeof schema;
    try {
      supplied.properties.pass.type = 'string';
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
    }
    return { json: { pass: true, reason: 'yes' } };
  });
  const judge = rubricJudge({ model, rubric: 'Correct.', template });
  const args = { evalCase: aCase('c', 'q'), output: 'a', ctx: fakeContext() };
  const first = await judge.score(args);
  schema.properties.pass.type = 'string';
  schema.required.reverse();
  const second = await judge.score(args);
  expect(schemas[1]).toEqual(schemas[0]);
  expect(model.requests[1]).toEqual(model.requests[0]);
  expect(schemas[0]).toMatchObject({ properties: { pass: { type: 'boolean' } } });
  expect(judgeData(second)).toEqual(judgeData(first));
});

const freeText = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/dag-free-text.json', import.meta.url), 'utf8'),
) as { text: string; slots: string[] };

it.each(freeText.slots)('escapes free-text DAG evidence in %s', async (slot) => {
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const judge = dagJudge({
    model,
    graph: binary,
    ...(slot === 'inputPicker' && { input: () => freeText.text }),
    ...(slot === 'outputPicker' && { output: () => freeText.text }),
    ...(slot === 'expectedPicker' && { expected: () => freeText.text }),
  });
  const result = await judge.score({
    evalCase: aCase(
      'c',
      slot === 'input' ? freeText.text : 'q',
      slot === 'expected' ? freeText.text : 'reference',
    ),
    output: slot === 'output' ? freeText.text : 'a',
    ctx: fakeContext(),
  });
  expect(result.pass).toBe(true);
  const prompt = model.requests[0]?.messages[1]?.content ?? '';
  const evidence = JSON.parse(
    prompt.split('<evidence>\n')[1]?.split('\n</evidence>')[0] ?? '',
  ) as Record<string, string>;
  const field = slot.replace('Picker', '');
  expect(evidence[field]).toBe(freeText.text);
});

it('refuses invalid structured DAG defaults before calling', async () => {
  const model = fakeModel([]);
  const judge = dagJudge({ model, graph: binary });
  await expect(
    judge.score({ evalCase: aCase('c', 'q'), output: { invalid: NaN }, ctx: fakeContext() }),
  ).rejects.toBeInstanceOf(TypeError);
  expect(model.requests).toHaveLength(0);
});

it('executes the guide calibration example and passes its stated evidence gates', async () => {
  const guide = readFileSync(new URL('../../../docs/guide.md', import.meta.url), 'utf8');
  const judgeSection =
    guide
      .split('## Judges for free text, with a calibration')[1]
      ?.split('### Compare two responses')[0] ?? '';
  const calibrationSection =
    guide
      .split('## Calibrate before you trust a judge')[1]
      ?.split('## Optional metric recipes')[0] ?? '';
  const sources = [judgeSection, calibrationSection].map((section) => {
    const code = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
    if (code === undefined) throw new Error('missing guide code fence');
    return stripTypeScriptTypes(code.replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, ''));
  });
  const report = (await runInNewContext(
    `(async () => { ${sources.join('\n')}\n return report; })()`,
    {
      fromFunction,
      rubricJudge,
      calibrate,
      expect,
    },
  )) as CalibrationReport;
  expect(report.n).toBe(10);
  expect(report.agreementInterval.low).toBeCloseTo(0.7224672001371107);
  expect(report.kappaInterval.low).toBeCloseTo(0.4449344002742215);
});
