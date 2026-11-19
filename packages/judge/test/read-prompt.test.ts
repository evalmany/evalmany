import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEval, runEval } from '@trialkit/core';
import { sha256Hex } from '@trialkit/core/util';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { calibrate, type MetricJudgeOptions, metricJudge, type PromptText } from '../src/index.js';
import { faithfulnessV1 } from '../src/metrics.js';
import { readPrompt } from '../src/node/yaml.js';
import { aCase, fakeContext, fakeModel, judgeData, promptHashOf, verdictText } from './helpers.js';

// Vitest does not transform .cts, and the alias of `@trialkit/cases/yaml` loads the source of that
// package. Give its parser lookup the resolver of this file, as the tests of the cases package do.
// Built-entry tests (`scripts/install-test.mjs`) exercise the real resolver.
vi.mock('../../cases/src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});
// Resolve after the hoisted cases-parser mock; a static import would load the .cts parser first.
vi.mock('../src/node/parser.cjs', async () => {
  const yaml = await import('../../cases/src/yaml.js');
  return { requireFromModule: () => yaml };
});

const folder = fileURLToPath(new URL('../../../spec/fixtures/read-prompt-files/', import.meta.url));
const file = (name: string) => join(folder, name);

interface Fixture {
  prompt?: PromptText;
  error?: { line?: number; reason: string };
}

const fixtures = JSON.parse(readFileSync(file('expected.json'), 'utf8')) as {
  files: Record<string, Fixture>;
};

function errorFrom(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error('the action threw a value that is not an Error');
  }
  throw new Error('expected the action to throw');
}

describe('readPrompt on the prompt-file corpus', () => {
  it('covers every prompt file in the corpus', () => {
    const names = readdirSync(folder).filter((name) => name.endsWith('.yaml'));
    expect(names.sort()).toEqual(Object.keys(fixtures.files).sort());
  });

  for (const [name, { prompt, error }] of Object.entries(fixtures.files)) {
    it(name, () => {
      if (error !== undefined) {
        const thrown = errorFrom(() => readPrompt(file(name)));
        expect(thrown).toBeInstanceOf(TypeError);
        const where = error.line === undefined ? file(name) : `${file(name)}:${error.line}`;
        expect(thrown.message).toBe(`${where}: ${error.reason}`);
      } else {
        // The exact text, byte for byte, and no other key.
        expect(readPrompt(file(name))).toStrictEqual(prompt);
      }
    });
  }

  it('keeps the error of the prompt check as the cause of a prompt that it refuses', () => {
    const thrown = errorFrom(() => readPrompt(file('missing-user.yaml')));
    expect(thrown.cause).toBeInstanceOf(TypeError);
    const reason = fixtures.files['missing-user.yaml']?.error?.reason;
    expect((thrown.cause as Error).message).toBe(reason);
  });

  it('reads a file with CRLF line breaks as the same prompt, so that a checkout keeps the hash', () => {
    // A Windows checkout with `core.autocrlf` writes CRLF. The text must not change with it.
    const lf = readFileSync(file('faithfulness.yaml'), 'utf8');
    const crlf = lf.replaceAll('\n', '\r\n');
    expect(crlf).not.toBe(lf);
    const scratch = mkdtempSync(join(tmpdir(), 'read-prompt-'));
    try {
      writeFileSync(join(scratch, 'faithfulness.yaml'), crlf);
      expect(readPrompt(join(scratch, 'faithfulness.yaml'))).toStrictEqual(
        fixtures.files['faithfulness.yaml']?.prompt,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a prompt file as the prompt of a metric judge', () => {
  const rubric = 'Treat a price as a factual claim.';
  const evidence = {
    request: 'Which plan includes phone support?',
    sources: ['Pro includes phone support.'],
    answer: 'The Pro plan.',
  };
  // What the judge sends for faithfulness.yaml, with this rubric and this evidence.
  const system =
    'You grade whether a support answer follows from its sources.\n\n' +
    'Rubric:\nTreat a price as a factual claim.';
  const user =
    '<question>\nWhich plan includes phone support?\n</question>\n\n' +
    '<sources>\n[{"id":1,"text":"Pro includes phone support."}]\n</sources>\n\n' +
    '<answer>\nThe Pro plan.\n</answer>\n\n' +
    'Reply with the JSON object only.';

  it('sends the exact text of the file in a run, and records the override', async () => {
    const model = fakeModel([verdictText(true, 'Supported.')]);
    const faithfulness = metricJudge(faithfulnessV1, {
      model,
      rubric,
      prompt: readPrompt(file('faithfulness.yaml')),
    });
    const run = await runEval(
      defineEval({
        name: 'support',
        dataset: { id: 'support', cases: [{ id: 'phone', input: evidence.request }] },
        task: async (question: string) => ({ ...evidence, request: question }),
        scorers: [faithfulness],
      }),
    );
    const score = run.cases[0]?.trials[0]?.scores[0];
    if (score === undefined) throw new Error('the eval gave no score');
    expect(score.pass).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect(model.systemPrompt()).toBe(system);
    expect(model.userPrompt()).toBe(user);
    // The metric stays faithfulness@1. The source says that the text came from the caller.
    expect(judgeData(score)['template']).toBe('faithfulness@1');
    expect(judgeData(score)['promptSource']).toBe('override');
    expect(promptHashOf(score)).toBe(`sha256:${await sha256Hex(system)}`);
  });

  it('tells `|` from `|-`: the line break at the end of a text is part of the prompt', async () => {
    const send = async (name: string) => {
      const model = fakeModel([verdictText(true)]);
      const judge = metricJudge(faithfulnessV1, { model, rubric, prompt: readPrompt(file(name)) });
      const score = await judge.score({
        evalCase: aCase('c', 'input'),
        output: evidence,
        ctx: fakeContext(),
      });
      return { system: model.systemPrompt(), user: model.userPrompt(), hash: promptHashOf(score) };
    };
    const stripped = await send('faithfulness.yaml');
    const kept = await send('keep-final-newline.yaml');
    expect([stripped.system, stripped.user]).toEqual([system, user]);
    expect([kept.system, kept.user]).toEqual([`${system}\n`, `${user}\n`]);
    expect(kept.hash).toBe(`sha256:${await sha256Hex(`${system}\n`)}`);
    expect(kept.hash).not.toBe(stripped.hash);
  });

  it('refuses a prompt with a placeholder that the metric does not have when the judge is made', () => {
    const model = fakeModel([]);
    // The file is a valid prompt: only the metric knows which placeholders it needs.
    const prompt = readPrompt(file('other-metric.yaml'));
    const thrown = errorFrom(() => metricJudge(faithfulnessV1, { model, prompt }));
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(
      'metricJudge: faithfulness@1: prompt.user has the unknown placeholder {{input}}; ' +
        'this metric knows {{request}}, {{sources}}, {{answer}} in user',
    );
    expect(model.requests).toEqual([]);
  });

  it('is the judge that calibrate reports, with the source override', async () => {
    const model = fakeModel([verdictText(true, 'Supported.')]);
    const judge = metricJudge(faithfulnessV1, {
      model,
      rubric,
      prompt: readPrompt(file('faithfulness.yaml')),
    });
    const report = await calibrate(judge, [
      { evalCase: aCase('phone', evidence.request), output: evidence, label: true },
    ]);
    expect(report.errors).toEqual([]);
    expect(report.judge).toMatchObject({ template: 'faithfulness@1', promptSource: 'override' });
    expect(report.judge?.promptHash).toBe(`sha256:${await sha256Hex(system)}`);
  });
});

describe('the type of readPrompt', () => {
  it('is the type of the prompt option, so a call needs no cast', () => {
    expectTypeOf(readPrompt).returns.toEqualTypeOf<PromptText>();
    expectTypeOf<PromptText>().toEqualTypeOf<NonNullable<MetricJudgeOptions['prompt']>>();
    // `tsc` checks this call like the rest of the file. A result of type `unknown` for each key,
    // as `readYamlMapping` gives, is TS2769 under `strict`.
    const judge = metricJudge(faithfulnessV1, {
      model: fakeModel([]),
      prompt: readPrompt(file('faithfulness.yaml')),
    });
    expectTypeOf(judge).toBeObject();
  });
});
