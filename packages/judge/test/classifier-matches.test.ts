import { readFileSync } from 'node:fs';
import { defineEval, isInfrastructureError, runEval } from '@evalmany/core';
import { expect, it, vi } from 'vitest';
import { calibrate, classifierJudge, classifierV1 } from '../src/index.js';
import { aCase, fakeContext, fakeModel, rejection } from './helpers.js';

interface Match {
  label: string;
  field: string;
  quote: string;
}

const shared = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/classifier-matches.json', import.meta.url), 'utf8'),
) as {
  input: string;
  output: string;
  choices: Record<string, number>;
  context: string;
  reference: string;
  settingsHash: string;
  expectedHash: string;
  scores: {
    id: string;
    match: 'one' | 'all';
    rubric?: string;
    matches: Match[];
    context?: boolean;
    reference?: boolean;
    expected?: string | string[];
    selected?: string[];
    label?: string;
    found: boolean[];
    value: number;
    pass: boolean;
  }[];
  invalid: { id: string; match?: 'one'; output?: string; matches: unknown; error: string }[];
  calibration: {
    ordinary: { reply: object; omitted: string };
    unrelated: {
      id: string;
      data: { matches: unknown[]; judge?: { template: string } };
      omitted: string;
    }[];
    clean: { matches: Match[]; unfoundQuotes: number };
    matches: Match[];
    unfoundQuotes: number;
  };
};
const { input, output, choices } = shared;
const rubric = 'Find supported labels.';
const reply = (matches: unknown) => ({ reason: 'See the exchange.', matches });

it.each(shared.scores)('classifies $id', async (row) => {
  const payload = reply(row.matches);
  const model = fakeModel([{ text: JSON.stringify(payload), json: payload }]);
  const judge = classifierJudge({
    model,
    choices,
    rubric: row.rubric ?? rubric,
    match: row.match,
    ...(row.context && { context: () => shared.context }),
    ...(row.reference && { expected: shared.reference }),
    ...(row.selected && { expectedLabels: (value: string | string[]) => value }),
  });
  const score = await judge.score({
    evalCase: aCase('c', input, row.expected),
    output,
    ctx: fakeContext(),
  });
  const template = row.match === 'one' ? 'classifier-match' : 'classifier-matches';
  const ordered = Object.keys(choices).flatMap((label) =>
    row.matches.filter((item) => item.label === label),
  );
  expect(judge.version).toBe(`${template}@1:reply`);
  expect(model.requests).toHaveLength(1);
  expect(model.requests[0]?.jsonSchema?.name).toBe(template);
  expect(model.userPrompt()).toContain(
    `<expected>\n${row.reference ? shared.reference : '(none)'}\n</expected>`,
  );
  expect(model.userPrompt()).toContain(
    `<context>\n${row.context ? shared.context : '(none)'}\n</context>`,
  );
  expect(score).toEqual({
    value: row.value,
    pass: row.pass,
    reason: payload.reason,
    data: {
      judge: expect.objectContaining({
        template: `${template}@1`,
        settingsHash: row.selected ? shared.expectedHash : shared.settingsHash,
      }),
      matches: ordered.map((item, index) => ({ ...item, found: row.found[index] })),
      ...(row.label && { label: row.label }),
      ...(row.selected && { expectedLabels: row.selected }),
    },
  });
});

it.each(shared.invalid)('counts usage but rejects $id as infrastructure', async (row) => {
  const usage = { inputTokens: 15, outputTokens: 8 };
  const model = fakeModel([{ json: reply(row.matches), usage }]);
  const ctx = fakeContext();
  const judge = classifierJudge({
    model,
    choices,
    rubric,
    match: row.match ?? 'all',
    expectedLabels: (value: string) => value,
  });
  const error = await rejection(
    Promise.resolve(
      judge.score({ evalCase: aCase('c', input, 'refund'), output: row.output ?? output, ctx }),
    ),
  );
  expect(isInfrastructureError(error)).toBe(true);
  expect(error.message).toContain(row.error);
  expect(ctx.usage).toEqual([usage]);
});

it('checks selected text once, not the raw input, prompt tags or a different field', async () => {
  const pick = vi.fn((value: { text: string }) => value.text);
  const matches = [
    { label: 'billing', field: 'input', quote: 'private' },
    { label: 'refund', field: 'output', quote: '<output>' },
    { label: 'cancel', field: 'expected', quote: '(none)' },
  ];
  const model = fakeModel([{ json: reply(matches) }]);
  const judge = classifierJudge({
    model,
    choices,
    rubric,
    match: 'all',
    input: pick,
    passLabel: (label) => label !== 'billing',
  });
  const result = await judge.score({
    evalCase: aCase('c', { text: input, note: 'private' }, '(none)'),
    output,
    ctx: fakeContext(),
  });
  expect(pick).toHaveBeenCalledTimes(1);
  expect(model.userPrompt()).not.toContain('private');
  expect(result).toMatchObject({
    pass: false,
    data: { matches: [{ found: false }, { found: true }, { found: false }] },
  });
});

it('applies the custom pass rule and checks a clean-case expectation inside defineEval', async () => {
  const model = fakeModel([
    { json: reply([{ label: 'refund', field: 'output', quote: 'refunded' }]) },
    { json: reply([]) },
  ]);
  const definition = defineEval({
    name: 'support',
    dataset: { cases: [{ id: 'c', input, expected: { issues: [] as string[] } }] },
    task: () => output,
    scorers: [
      classifierJudge({
        name: 'goal',
        model,
        choices,
        rubric,
        match: 'one',
        passLabel: (label) => label === 'refund',
      }),
      classifierJudge({
        name: 'issues',
        model,
        choices,
        rubric,
        match: 'all',
        expectedLabels: (value: { issues: string[] }) => value.issues,
      }),
    ],
  });
  expect((await runEval(definition)).summary.ok).toBe(true);
});

it('rejects invalid options and label selections before spending a call', async () => {
  const model = fakeModel([]);
  const base = { model, choices, rubric, match: 'all' as const };
  expect(() => classifierJudge({ ...base, match: 'many' as 'all' })).toThrow(/match.*many/);
  expect(() => classifierJudge({ ...base, template: classifierV1 })).toThrow(/match.*template/);
  expect(() =>
    classifierJudge({ ...base, passLabel: () => true, expectedLabels: () => [] }),
  ).toThrow(/passLabel.*expectedLabels/);
  for (const labels of [undefined, ['other']]) {
    const judge = classifierJudge({ ...base, expectedLabels: () => labels });
    await expect(
      judge.score({ evalCase: aCase('c', input, 'present'), output, ctx: fakeContext() }),
    ).rejects.toThrow(/expectedLabels/);
  }
  const missing = classifierJudge({ ...base, expectedLabels: () => [] });
  await expect(
    missing.score({ evalCase: aCase('c', input), output, ctx: fakeContext() }),
  ).rejects.toThrow(/expectedLabels/);
  expect(model.requests).toEqual([]);
});

it('counts unfound quotes on the first scored call only, not per case or per repeat', async () => {
  const model = fakeModel(() => ({ json: reply(shared.calibration.matches) }));
  const judge = classifierJudge({ model, choices, rubric, match: 'all' });
  const report = await calibrate(judge, [{ evalCase: aCase('c', input), output, label: false }], {
    repeats: 2,
  });
  expect(report).toMatchObject({
    n: 1,
    agreement: 1,
    errors: [],
    unfoundQuotes: shared.calibration.unfoundQuotes,
    stability: { stable: 1 },
  });
  const noLabel = await calibrate(judge, [
    { evalCase: aCase('c', input), output, label: 'billing' },
  ]);
  expect(noLabel.n).toBe(0);
  expect(noLabel).not.toHaveProperty('unfoundQuotes');
  expect(noLabel.errors[0]?.message).toContain('data.label');
});

it.each(shared.calibration.unrelated)('omits quote counts: $id', async ({ data, omitted }) => {
  const keywords = {
    name: 'keywords',
    version: '1',
    score: () => ({ value: 1, pass: true, data }),
  };
  const report = await calibrate(keywords, [{ evalCase: aCase('c', input), output, label: true }]);
  expect(report).toMatchObject({ n: 1, agreement: 1, judge: data.judge ?? null });
  expect(report).not.toHaveProperty(omitted);
});

it('distinguishes a clean match list from a judge without evidence quotes', async () => {
  const { ordinary, clean } = shared.calibration;
  const labeled = [{ evalCase: aCase('c', input), output, label: true }];
  const plain = classifierJudge({ model: fakeModel([{ json: ordinary.reply }]), choices, rubric });
  const report = await calibrate(plain, labeled);
  expect(report.n).toBe(1);
  expect(report).not.toHaveProperty(ordinary.omitted);
  const judge = classifierJudge({
    model: fakeModel([{ json: reply(clean.matches) }]),
    choices,
    rubric,
    match: 'one',
  });
  expect((await calibrate(judge, labeled)).unfoundQuotes).toBe(clean.unfoundQuotes);
});
