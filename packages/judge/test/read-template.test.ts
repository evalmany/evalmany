import { readdirSync, readFileSync } from 'node:fs';
import type { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadTemplate, type Metric, metricJudge } from '../src/index.js';
import { faithfulnessV1 } from '../src/metrics.js';
import { readTemplate } from '../src/node/yaml.js';
import { aCase, fakeContext, fakeModel, judgeData, verdictText } from './helpers.js';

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

const folder = fileURLToPath(
  new URL('../../../spec/fixtures/read-template-files/', import.meta.url),
);

interface Fixture {
  template?: Record<string, unknown>;
  error?: { line?: number; reason: string };
}

const fixtures = JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8')) as {
  files: Record<string, Fixture>;
};

function errorFrom(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error('the reader threw a value that is not an Error');
  }
  throw new Error('expected the reader to throw');
}

describe('readTemplate on the template-file corpus', () => {
  it('covers every template file in the corpus', () => {
    const names = readdirSync(folder).filter((name) => name.endsWith('.yaml'));
    expect(names.sort()).toEqual(Object.keys(fixtures.files).sort());
  });

  for (const [name, { template, error }] of Object.entries(fixtures.files)) {
    it(name, () => {
      const file = join(folder, name);
      if (error !== undefined) {
        const thrown = errorFrom(() => readTemplate(file));
        expect(thrown).toBeInstanceOf(TypeError);
        const where = error.line === undefined ? file : `${file}:${error.line}`;
        expect(thrown.message).toBe(`${where}: ${error.reason}`);
      } else {
        const loaded = readTemplate(file);
        expect(JSON.parse(JSON.stringify(loaded))).toEqual(template);
        // The result is what `loadTemplate` makes of the same data.
        expect(loaded).toEqual(loadTemplate(template));
      }
    });
  }

  it('keeps the error of loadTemplate as the cause of a template that it refuses', () => {
    const thrown = errorFrom(() => readTemplate(join(folder, 'version-number.yaml')));
    expect(thrown.cause).toBeInstanceOf(TypeError);
    expect((thrown.cause as Error).message).toBe(
      fixtures.files['version-number.yaml']?.error?.reason,
    );
  });
});

describe('a template file as a metric', () => {
  it('makes a metric judge that sends the text of the file', async () => {
    const mine: Metric<{ request: string; answer: string }> = {
      template: readTemplate(join(folder, 'metric.yaml')),
    };
    const model = fakeModel([verdictText(true, 'Polite.')]);
    const judge = metricJudge(mine, { model });
    const score = await judge.score({
      evalCase: aCase('c', 'input'),
      output: { request: 'Can I pay later?', answer: 'Yes, thank you for asking.' },
      ctx: fakeContext(),
    });
    expect([judge.name, judge.version]).toEqual(['polite-answer', 'polite-answer@1:reply2']);
    expect(score.pass).toBe(true);
    expect(judgeData(score)['template']).toBe('polite-answer@1');
    expect(model.systemPrompt()).toContain('The answer is polite.');
    expect(model.userPrompt()).toBe(
      '<request>\nCan I pay later?\n</request>\n\n' +
        '<answer>\nYes, thank you for asking.\n</answer>\n\n' +
        'Assess the evidence. Reply with the JSON object only.',
    );
  });

  it('gives the system and user text of a file to a built-in metric as its prompt', async () => {
    const { system, user } = readTemplate(join(folder, 'faithfulness-strict.yaml'));
    const model = fakeModel([verdictText(true, 'Supported.')]);
    const judge = metricJudge(faithfulnessV1, { model, prompt: { system, user } });
    const score = await judge.score({
      evalCase: aCase('c', 'input'),
      output: {
        request: 'Which plan includes phone support?',
        sources: ['Pro includes phone support.'],
        answer: 'The Pro plan.',
      },
      ctx: fakeContext(),
    });
    // The metric stays faithfulness@1: only its system and user text came from the file.
    expect(judge.version).toBe('faithfulness@1:reply2');
    expect(judgeData(score)['template']).toBe('faithfulness@1');
    expect(judgeData(score)['promptSource']).toBe('override');
    expect(model.systemPrompt()).toBe(system.replace('{{rubric}}', '(none)'));
    expect(model.userPrompt()).toBe(
      '<request>\nWhich plan includes phone support?\n</request>\n\n' +
        '<sources>\n[{"id":1,"text":"Pro includes phone support."}]\n</sources>\n\n' +
        '<answer>\nThe Pro plan.\n</answer>',
    );
  });
});
