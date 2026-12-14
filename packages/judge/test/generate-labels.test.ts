import { readFileSync } from 'node:fs';
import { isInfrastructureError } from '@trialkit/core';
import { expect, it } from 'vitest';
import { generateLabels } from '../src/generate.js';
import { fakeModel, rejection } from './helpers.js';

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../spec/${path}`, import.meta.url), 'utf8'));
const { rubric, examples, user, labels, metadata, usage, invalidUsage, invalid } = fixture(
  'fixtures/generate-labels.json',
) as {
  rubric: string;
  examples: string[];
  user: string;
  labels: { label: string; description: string }[];
  metadata: object;
  usage: { inputTokens: number; outputTokens: number; cost: number };
  invalidUsage: { inputTokens: number };
  invalid: { id: string; reply: object; error: string }[];
};
const template = fixture('generation-templates/classifier-labels.v1.json');

it('drafts labels in one bounded call from the selected strings, not a mutable pool', async () => {
  const model = fakeModel(
    [{ text: JSON.stringify({ labels }), json: { labels }, model: 'labels-v1', usage }],
    'fake:labels',
  );
  const draft = await generateLabels({ model, rubric, examples });
  expect(draft).toStrictEqual({ rows: labels.map((label) => ({ ...label, metadata })), usage });
  expect(model.requests).toEqual([
    {
      messages: [
        { role: 'system', content: template.system },
        { role: 'user', content: user },
      ],
      maxOutputTokens: 4096,
      jsonSchema: { name: 'classifier-labels', schema: template.schema },
    },
  ]);
  expect(model.signals[0]).toBeInstanceOf(AbortSignal);
});

it('omits unreported usage and rejects malformed usage even when the labels are valid', async () => {
  const model = fakeModel([{ json: { labels } }, { json: { labels }, usage: invalidUsage }]);
  expect(await generateLabels({ model, rubric, examples })).not.toHaveProperty('usage');
  const failure = await rejection(generateLabels({ model, rubric, examples }));
  expect(isInfrastructureError(failure)).toBe(true);
  expect(failure.message).toContain('invalid usage');
});

it.each(invalid)('refuses the whole draft: $id', async ({ reply, error }) => {
  const model = fakeModel([{ json: reply }]);
  const failure = await rejection(generateLabels({ model, rubric, examples }));
  expect(isInfrastructureError(failure)).toBe(true);
  expect(failure.message).toContain(error);
});

it('refuses disagreement between text and structured output, and wraps provider failures', async () => {
  const model = fakeModel([
    { text: JSON.stringify({ labels: labels.slice(0, 1) }), json: { labels } },
  ]);
  const mismatch = await rejection(generateLabels({ model, rubric, examples }));
  expect(isInfrastructureError(mismatch)).toBe(true);
  expect(mismatch.message).toContain('must match');
  const failed = fakeModel(() => {
    throw new Error('unavailable');
  });
  expect(
    isInfrastructureError(await rejection(generateLabels({ model: failed, rubric, examples }))),
  ).toBe(true);
  expect(failed.requests).toHaveLength(1);
});

it('rejects bad options and oversized prompts before making a call', async () => {
  const model = fakeModel([]);
  await expect(generateLabels({ model, rubric: ' ', examples })).rejects.toThrow('rubric');
  for (const values of [[], ['\ufeff'], ['\ud800'], [42], 'text']) {
    await expect(generateLabels({ model, rubric, examples: values as string[] })).rejects.toThrow(
      'examples',
    );
  }
  await expect(generateLabels({ model, rubric, examples: ['é'.repeat(32_768)] })).rejects.toThrow(
    '65536',
  );
  await expect(generateLabels({ model, rubric, examples, ...{ typo: true } })).rejects.toThrow(
    'typo',
  );
  expect(model.requests).toEqual([]);
});
