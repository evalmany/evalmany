import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifierJudge, rubricJudge } from '../src/index.js';
import { aCase, fakeContext, fakeModel, promptHashOf } from './helpers.js';

interface PromptCase {
  kind: 'rubric' | 'classifier';
  version: string;
  rubric: string;
  input: { question: string };
  output: string;
  expected: { secret: string };
  context: string | null;
  choices: Record<string, number> | null;
  system: string;
  user: string;
  promptHash: string;
}

const cases = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/judge-prompts/cases.json', import.meta.url), 'utf8'),
) as PromptCase[];

describe('shared assembled prompts', () => {
  it.each(cases)('$kind version $version', async (row) => {
    const reply =
      row.kind === 'rubric' ? '{"reason":"r","pass":true}' : '{"reason":"r","label":"good"}';
    const model = fakeModel([reply]);
    const common = {
      model,
      rubric: row.rubric,
      ...(row.context !== null && { context: () => row.context as string }),
    };
    const judge =
      row.kind === 'rubric'
        ? rubricJudge(common)
        : classifierJudge({ ...common, choices: row.choices ?? {} });
    const score = await judge.score({
      evalCase: aCase('case', row.input, row.expected),
      output: row.output,
      ctx: fakeContext(),
    });
    expect(judge.version).toBe(`${row.kind}@${row.version}`);
    expect(model.systemPrompt()).toBe(row.system);
    expect(model.userPrompt()).toBe(row.user);
    expect(promptHashOf(score)).toBe(row.promptHash);
  });
});
