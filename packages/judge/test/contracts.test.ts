import { readFileSync } from 'node:fs';
import { isInfrastructureError, type ModelClient, runEval, type Scorer } from '@trialkit/core';
import { canonicalJson, isPlainObject, sha256Hex } from '@trialkit/core/util';
import { describe, expect, it, vi } from 'vitest';
import {
  classifierJudge,
  classifierV1,
  loadTemplate,
  metricJudge,
  pairwiseJudge,
  rubricJudge,
  rubricV1,
  trajectoryJudge,
} from '../src/index.js';
import * as metrics from '../src/metrics.js';
import { openaiModel } from '../src/openai.js';
import { parseChoice, parseVerdict } from '../src/reply.js';
import * as templates from '../src/templates.js';
import { aCase, fakeContext, fakeModel, verdictText } from './helpers.js';

interface Row {
  id: string;
  value?: unknown;
  error?: string;
}
interface ReplyRow extends Row {
  text?: string;
  json?: unknown;
  pass?: boolean;
  label?: string;
  reason?: string;
}
interface ContractRow extends Row {
  template: 'requires-expected' | 'no-expected' | 'fixed-labels';
  expected?: unknown;
  fixed?: string;
  choices?: Record<string, number>;
  creationError?: string;
}
interface SettingsRow {
  id: string;
  /** The judge that the row describes. Default: a classifier. */
  judge?: 'rubric' | 'trajectory';
  /** A classifier that takes its pass rule from `settings.passByLabel`. */
  custom?: boolean;
  /** What the judge records in `data.judge`, and what `settingsHash` covers. */
  settings: {
    temperature: number | null;
    evidence: string;
    choices?: Record<string, number>;
    passByLabel?: Record<string, boolean>;
  };
  settingsHash: string;
}
const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../../spec/fixtures/${name}.json`, import.meta.url), 'utf8'));

/**
 * The template kinds of the `contracts` rows. The built-in metric templates are metric templates,
 * which these judges refuse, so each kind is a generic template with the fields that the row tests.
 */
const contractTemplates = {
  'requires-expected': loadTemplate({ ...rubricV1, requires: ['expected'] }),
  'no-expected': loadTemplate({
    ...rubricV1,
    user: '<input>\n{{input}}\n</input>\n\n<output>\n{{output}}\n</output>\n\nAssess the evidence. Reply with the JSON object only.',
  }),
  'fixed-labels': loadTemplate({
    ...classifierV1,
    labels: ['sufficient', 'insufficient', 'conflicting'],
  }),
};
const replies = fixture<{
  verdict: ReplyRow[];
  choice: ReplyRow[];
}>('judge-replies');
const options = fixture<{
  rubrics: Row[];
  temperatures: Row[];
  choices: (Row & { labels?: string[]; cause?: string })[];
  references: (Row & { picked?: boolean; fixed?: string; text: string; calls: number })[];
  defaultText: (Row & { text?: string; hashText?: string })[];
  contracts: ContractRow[];
  creationOrder: {
    id: string;
    judge: string;
    template: string;
    options?: Record<string, unknown>;
    context?: boolean;
    error: string;
  }[];
  ownText: { id: string; metric?: boolean; options: Record<string, unknown>; error: string }[];
  passRuleLast: {
    id: string;
    options?: Record<string, unknown>;
    template?: 'fixed-labels';
    error: string;
  }[];
  templates: (Row & {
    base: 'verdict' | 'choice';
    patch: Record<string, unknown>;
    omit?: string;
    error: string;
  })[];
  settings: SettingsRow[];
}>('judge-options');

function acceptedOrError(make: () => unknown, error: string | undefined): void {
  if (error === undefined) expect(make).not.toThrow();
  else expect(make).toThrow(error);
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

/** The reply that the judge of a `settings` row reads. */
function replyOf({ settings }: SettingsRow): Record<string, unknown> {
  return settings.choices === undefined
    ? { reason: 'r', pass: true }
    : { reason: 'r', label: 'ok' };
}

/** The judge that a `settings` row describes: a classifier unless the row names another kind. */
function judgeOf(
  { judge: kind, custom, settings }: SettingsRow,
  model: ModelClient,
  pass: (label: string) => boolean,
): Scorer<unknown, unknown, unknown> {
  const { choices, temperature } = settings;
  const common = { model, rubric: 'r', ...(temperature !== null && { temperature }) };
  if (choices !== undefined) {
    return classifierJudge({ ...common, choices, ...(custom && { passLabel: pass }) });
  }
  return kind === 'trajectory' ? trajectoryJudge(common) : rubricJudge(common);
}

describe('shared judge replies', () => {
  for (const kind of ['verdict', 'choice'] as const) {
    it.each(replies[kind])(`${kind}: $id`, (row) => {
      const reply = { text: row.text ?? '', model: 'fake', json: row.json };
      const read = () =>
        kind === 'verdict' ? parseVerdict(reply) : parseChoice(reply, new Map([['neutral', 0.5]]));
      if (row.error !== undefined) {
        expect(read).toThrow(row.error);
        try {
          read();
        } catch (error) {
          expect(isInfrastructureError(error)).toBe(true);
        }
      } else {
        const score = read();
        expect(score.reason).toBe(row.reason ?? 'r');
        if (kind === 'verdict') expect(score).toHaveProperty('pass', row.pass);
        else expect(score).toMatchObject({ label: row.label, value: row.value });
      }
    });
  }
});

describe('shared judge options', () => {
  it.each(options.rubrics)('rubric: $id', ({ value, error }) => {
    const model = fakeModel([]);
    for (const make of [
      () => rubricJudge({ model, rubric: value as string }),
      () => classifierJudge({ model, rubric: value as string, choices: { yes: 1 } }),
      () => trajectoryJudge({ model, rubric: value as string }),
      () => metricJudge(metrics.faithfulnessV1, { model, rubric: value as string }),
      () => pairwiseJudge({ model, rubric: value as string }),
    ])
      acceptedOrError(make, error);
    expect(model.requests).toEqual([]);
  });
  it.each(options.temperatures)('temperature: $id', ({ value, error }) => {
    acceptedOrError(
      () => rubricJudge({ model: fakeModel([]), rubric: 'r', temperature: value as number }),
      error,
    );
  });
  it.each(options.choices)('choices: $id', async ({ value, error, cause, labels }) => {
    const model = fakeModel([{ json: { reason: 'r', label: labels?.[0] } }]);
    const make = () =>
      classifierJudge({ model, rubric: 'r', choices: value as Record<string, number> });
    if (error !== undefined) {
      const thrown = thrownBy(make);
      expect(thrown.message).toContain(error);
      if (cause !== undefined) {
        expect(thrown.cause).toBeInstanceOf(TypeError);
        expect((thrown.cause as TypeError).message).toContain(cause);
      }
      expect(model.requests).toEqual([]);
      return;
    }
    await make().score({ evalCase: aCase('c', 'q'), output: 'a', ctx: fakeContext() });
    expect(model.systemPrompt()).toContain(
      (labels ?? []).map((label) => `- ${JSON.stringify(label)}`).join('\n'),
    );
  });
  it.each(options.references)('reference: $id', async (row) => {
    const model = fakeModel([verdictText(true)]);
    const pick = vi.fn((value: unknown) => {
      if (
        typeof value === 'object' &&
        value !== null &&
        'answer' in value &&
        typeof value.answer === 'string'
      ) {
        return value.answer;
      }
      throw new Error('the reference picker received no answer');
    });
    const judge = rubricJudge({
      model,
      rubric: 'r',
      ...(row.picked && { expected: pick }),
      ...(row.fixed !== undefined && { expected: row.fixed }),
    });
    await judge.score({ evalCase: aCase('c', 'q', row.value), output: 'a', ctx: fakeContext() });
    expect(pick).toHaveBeenCalledTimes(row.calls);
    expect(model.userPrompt()).toContain(`<expected>\n${row.text}\n</expected>`);
  });
  it.each(options.defaultText)('default text: $id', async ({ value, text, error, hashText }) => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: 'r' });
    const result = judge.score({ evalCase: aCase('c', 'q'), output: value, ctx: fakeContext() });
    if (error !== undefined) {
      await expect(result).rejects.toThrow(error);
      expect(model.requests).toEqual([]);
    } else {
      await result;
      expect(model.userPrompt()).toContain(`<output>\n${text}\n</output>`);
      if (hashText !== undefined) {
        const hashedModel = fakeModel([verdictText(true)]);
        const hashed = rubricJudge({
          model: hashedModel,
          rubric: 'r',
          template: { ...rubricV1, system: '{{input}}' },
        });
        const recorded = await hashed.score({
          evalCase: aCase('c', value),
          output: 'a',
          ctx: fakeContext(),
        });
        expect(recorded.data).toMatchObject({
          judge: { promptHash: `sha256:${await sha256Hex(hashText)}` },
        });
        expect(hashedModel.systemPrompt()).toBe(value);
      }
    }
  });
  it.each(options.contracts)('template contract: $id', async (row) => {
    const model = fakeModel([{ json: { reason: 'r', pass: true } }]);
    const make = () => {
      if (row.template === 'fixed-labels') {
        return classifierJudge({
          model,
          rubric: 'r',
          template: contractTemplates['fixed-labels'],
          choices: row.choices ?? {},
        });
      }
      return rubricJudge({
        model,
        rubric: 'r',
        template: contractTemplates[row.template],
        ...(row.fixed !== undefined && { expected: row.fixed }),
      });
    };
    if (row.creationError !== undefined) {
      expect(make).toThrow(row.creationError);
      expect(model.requests).toEqual([]);
      return;
    }
    const judge = make();
    if (row.template === 'fixed-labels') return;
    const result = judge.score({
      evalCase: aCase('c', 'q', row.expected),
      output: 'evidence',
      ctx: fakeContext(),
    });
    if (row.error !== undefined) {
      await expect(result).rejects.toThrow(row.error);
      expect(model.requests).toEqual([]);
    } else await expect(result).resolves.toMatchObject({ pass: true });
  });
  it.each(options.passRuleLast)(
    'pass rule runs last: $id',
    ({ options: patch, template, error }) => {
      const model = fakeModel([]);
      const pass = vi.fn((): boolean => {
        throw new Error('the pass rule ran');
      });
      const make = () =>
        classifierJudge({
          model,
          rubric: 'r',
          choices: { yes: 1, no: 0 },
          passLabel: pass,
          ...(template && { template: contractTemplates['fixed-labels'] }),
          ...patch,
        } as never);
      expect(thrownBy(make).message).toContain(error);
      expect(pass).not.toHaveBeenCalled();
      expect(model.requests).toEqual([]);
    },
  );
  it.each(options.creationOrder)('creation check order: $id', (row) => {
    const model = fakeModel([]);
    const selected = Reflect.get({ ...templates, ...metrics }, row.template);
    const template = selected?.template ?? selected;
    const make = row.judge === 'classifier' ? classifierJudge : rubricJudge;
    const common = {
      model,
      rubric: 'r',
      template,
      ...(row.context && { context: () => 'context' }),
      ...row.options,
    };
    const thrown = thrownBy(() =>
      row.judge === 'classifier'
        ? make({ ...common, choices: { yes: 1 } } as never)
        : make(common as never),
    );
    expect(thrown.message).toContain(row.error);
    expect(model.requests).toEqual([]);
  });
  it.each(options.ownText)('judge-owned text: $id', (row) => {
    const model = fakeModel([]);
    if (row.metric) {
      expect(
        thrownBy(() => metricJudge(metrics.faithfulnessV1, { model, ...row.options })).message,
      ).toContain(row.error);
      expect(model.requests).toEqual([]);
      return;
    }
    for (const make of [
      () => rubricJudge({ model, rubric: 'r', ...row.options }),
      () => classifierJudge({ model, rubric: 'r', choices: { yes: 1 }, ...row.options }),
      () => trajectoryJudge({ model, rubric: 'r', ...row.options }),
    ])
      expect(thrownBy(make).message).toContain(row.error);
    expect(model.requests).toEqual([]);
  });
  it.each(options.templates)('template metadata: $id', (row) => {
    const base = row.base === 'verdict' ? rubricV1 : classifierV1;
    const { schema: patch } = row.patch;
    const schema = isPlainObject(patch) ? { ...base.schema, ...patch } : patch;
    const data = { ...base, ...row.patch, ...(Object.hasOwn(row.patch, 'schema') && { schema }) };
    if (row.omit) Reflect.deleteProperty(data, row.omit);
    const thrown = thrownBy(() => loadTemplate(data));
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(row.error);
  });
  it.each(options.settings)('settings provenance: $id', async (row) => {
    const { judge: kind, settings, settingsHash } = row;
    const pass = vi.fn((label: string) => settings.passByLabel?.[label] as boolean);
    const judge = judgeOf(row, fakeModel([{ json: replyOf(row) }]), pass);
    if (row.custom) expect(pass.mock.calls.flat()).toEqual(Object.keys(settings.choices ?? {}));
    const result = await judge.score({
      evalCase: aCase('c', 'q'),
      output: 'a',
      ctx: fakeContext(),
      ...(kind === 'trajectory' && {
        spans: [{ name: 'chat', spanId: 's', status: 'ok' as const, attributes: {} }],
      }),
    });
    expect(`sha256:${await sha256Hex(canonicalJson(settings))}`).toBe(settingsHash);
    expect(result.data).toMatchObject({ judge: { ...settings, settingsHash } });
    if (row.custom) expect(pass.mock.calls.flat()).toEqual(Object.keys(settings.choices ?? {}));
  });
});

it.each(['input', 'output', 'expected', 'context'] as const)(
  'refuses a non-string %s picker before a model call',
  async (picker) => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: 'r', [picker]: () => 42 } as never);
    await expect(
      judge.score({ evalCase: aCase('c', 'q', 'reference'), output: 'a', ctx: fakeContext() }),
    ).rejects.toThrow('must return a string');
    expect(model.requests).toEqual([]);
  },
);

it('refuses unsatisfiable reply schemas at template load', () => {
  expect(() =>
    loadTemplate({ ...rubricV1, schema: { ...rubricV1.schema, required: ['score'] } }),
  ).toThrow('schema');
});

it('classifies a judge-owned surrogate as misuse before any model call', async () => {
  const model = fakeModel([]);
  const result = await runEval(
    {
      name: 'unicode',
      dataset: { cases: [aCase('c', 'q')] },
      scorers: [rubricJudge({ model, rubric: 'r' })],
      task() {
        rubricJudge({ model, rubric: 'bad \ud800' });
        return 'a';
      },
    },
    { reporters: [] },
  );
  expect(result.cases[0]?.outcome).toBe('error');
  expect(model.requests).toEqual([]);
});

it('rejects empty names at judge creation', () => {
  expect(() => rubricJudge({ model: fakeModel([]), rubric: 'r', name: '' })).toThrow(
    'name must be a non-empty string',
  );
});

it('freezes built-in templates through nested schema descriptions and required lists', () => {
  for (const item of [...Object.values(templates), ...Object.values(metrics)]) {
    // A metric constant is a frozen `{ template }`.
    expect(Object.isFrozen(item)).toBe(true);
    const template = 'template' in item ? item.template : item;
    expect(Object.isFrozen(template)).toBe(true);
    expect(Object.isFrozen(template.schema)).toBe(true);
    const { properties, required } = template.schema;
    expect(Object.isFrozen(properties)).toBe(true);
    expect(Object.isFrozen(required)).toBe(true);
    if (!isPlainObject(properties)) throw new Error('the built-in schema has no properties');
    const { reason } = properties;
    expect(Object.isFrozen(reason)).toBe(true);
    if (!isPlainObject(reason)) throw new Error('the built-in schema has no reason');
    expect(Reflect.set(reason, 'description', 'changed')).toBe(false);
  }
});

it('narrows trajectory input without sending unrelated fields', async () => {
  const model = fakeModel([verdictText(true)]);
  const judge = trajectoryJudge({
    model,
    rubric: 'r',
    input: (input: { task: string; private: string }) => input.task,
  });
  await judge.score({
    evalCase: aCase('c', { task: 'public task', private: 'secret' }),
    output: 'not sent',
    ctx: fakeContext(),
    spans: [{ name: 'chat', spanId: 's', status: 'ok', attributes: {} }],
  });
  expect(model.userPrompt()).toContain('<input>\npublic task\n</input>');
  expect(model.userPrompt()).not.toContain('secret');
});

it('classifies an unrenderable trajectory as misuse without a model call', async () => {
  const model = fakeModel([verdictText(true)]);
  const judge = trajectoryJudge({ model, rubric: 'r' });
  const result = await runEval({
    name: 'trajectory',
    dataset: { cases: [aCase('c', 'q')] },
    task: (_input, ctx) => {
      ctx.span({
        name: 'chat',
        spanId: 's',
        status: 'ok',
        attributes: { 'gen_ai.output.messages': '\ud83d' },
      });
      return 'a';
    },
    scorers: [judge],
  });
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.reason).toContain('trajectory');
  expect(model.requests).toEqual([]);
});

it.each([undefined, null])(
  'suggests a picker or a test-form run for absent input (%s)',
  async (input) => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: 'r' });
    await expect(async () =>
      judge.score({ evalCase: aCase('c', input), output: 'a', ctx: fakeContext() }),
    ).rejects.toThrow(
      'add an explicit input picker, or in a test-form eval call run() with a non-null input before scoring',
    );
    expect(model.requests).toEqual([]);
  },
);

const cycle: { self?: unknown } = {};
cycle.self = cycle;
it.each([undefined, null, 1n, Symbol('s'), () => 1, new Map(), cycle, Number.NaN])(
  'refuses non-JSON default text without losing it as a quality failure: %s',
  async (value) => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: 'r' });
    const delegated: Scorer<unknown, unknown> = {
      ...judge,
      score: (args) => judge.score({ ...args, output: value }),
    };
    const result = await runEval({
      name: 'default',
      dataset: { cases: [aCase('c', 'q')] },
      task: () => 'a',
      scorers: [delegated],
    });
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('add an explicit output picker');
    expect(model.requests).toEqual([]);
  },
);

it.each([
  ['http://127.0.0.1:8000/v1', '127.0.0.1:8000:m'],
  ['http://127.0.0.1/v1', '127.0.0.1:m'],
  ['http://[::1]:8000/v1', '[::1]:8000:m'],
])('keeps the IP address in the default id for %s', (baseURL, id) => {
  const client = { baseURL, chat: { completions: { create: async () => ({ model: 'm' }) } } };
  expect(openaiModel({ client, model: 'm' }).id).toBe(id);
});

it('rejects invalid and throwing pass rules at creation', () => {
  const model = fakeModel([]);
  for (const value of [undefined, null, 1, 'yes']) {
    expect(() =>
      classifierJudge({
        model,
        rubric: 'r',
        choices: { ok: 1 },
        passLabel: (() => value) as never,
      }),
    ).toThrow('must return a boolean');
  }
  expect(() =>
    classifierJudge({
      model,
      rubric: 'r',
      choices: { ok: 1 },
      passLabel: () => {
        throw new Error('pass rule broke');
      },
    }),
  ).toThrow('pass rule broke');
  expect(model.requests).toEqual([]);
});

it('uses required references and labels from custom template metadata', async () => {
  const model = fakeModel([verdictText(true)]);
  const template = loadTemplate({ ...rubricV1, id: 'custom-reference', requires: ['expected'] });
  const judge = rubricJudge({ model, rubric: 'r', template });
  await expect(
    judge.score({ evalCase: aCase('c', 'q'), output: 'a', ctx: fakeContext() }),
  ).rejects.toThrow('requires a nonblank expected');
  expect(model.requests).toEqual([]);
  await expect(
    judge.score({ evalCase: aCase('c', 'q', 'reference'), output: 'a', ctx: fakeContext() }),
  ).resolves.toMatchObject({ pass: true });
  const labeled = loadTemplate({ ...classifierV1, id: 'custom-labels', labels: ['a', 'b'] });
  expect(() =>
    classifierJudge({ model, rubric: 'r', template: labeled, choices: { yes: 1 } }),
  ).toThrow('requires labels');
});

it('gives a loaded template its own metadata arrays and leaves the data as it was', () => {
  const data = { ...classifierV1, id: 'own', requires: ['expected'], labels: ['a', 'b'] };
  const before = structuredClone(data);
  const template = loadTemplate(data);
  expect(data).toEqual(before);
  expect(template.requires).toEqual(['expected']);
  expect(template.labels).toEqual(['a', 'b']);
  data.requires.push('other');
  data.labels.push('c');
  expect(template.requires).toEqual(['expected']);
  expect(template.labels).toEqual(['a', 'b']);
});
