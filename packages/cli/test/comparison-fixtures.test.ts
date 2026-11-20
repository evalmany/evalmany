import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toJson } from '../src/commands/output.js';
import type { Comparison, EvalComparison, GateRule, NotCompared } from '../src/model/types.js';
import {
  idsText,
  notComparedText,
  regressionText,
  renderComparison,
} from '../src/render/comparison.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
// A model holds the fields that its text reads. `spec/cli.md` describes the file.
const fixtures = JSON.parse(readFileSync(new URL('comparison-cases.json', root), 'utf8')) as {
  renders: {
    name: string;
    format: 'text' | 'markdown' | 'json';
    model: unknown;
    expected: string;
  }[];
  regressionTexts: { name: string; evaluation: unknown; gate: GateRule; expected: string }[];
  notComparedTexts: { name: string; series: NotCompared; expected: string }[];
  idsTexts: { name: string; ids: string[]; expected: string }[];
};

describe('shared comparison fixtures', () => {
  it.each(fixtures.renders)('writes $name as $format', ({ format, model, expected }) => {
    const text = format === 'json' ? toJson(model) : renderComparison(model as Comparison, format);
    expect(text).toBe(readFileSync(new URL(expected, root), 'utf8'));
  });

  it.each(fixtures.regressionTexts)(
    'names the reasons: $name',
    ({ evaluation, gate, expected }) => {
      expect(regressionText(evaluation as EvalComparison, gate)).toBe(expected);
    },
  );

  it.each(fixtures.notComparedTexts)('says why a series was not compared: $name', (row) => {
    expect(notComparedText(row.series)).toBe(row.expected);
  });

  it.each(fixtures.idsTexts)('lists the first ids: $name', ({ ids, expected }) => {
    expect(idsText(ids)).toBe(expected);
  });
});
