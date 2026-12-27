// The rates and the lines that a command prints for a recipe. `class-rates.json` of the spec pins
// them for both languages: the numbers to 1e-12 and the text exactly.
import { wilson } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { classesOf, classRates, summaryLines } from '../calibrate.ts';
import { type RecipeReport, recipeOf } from '../recipes.ts';
import { readSpec } from './support.ts';

interface Row {
  name: string;
  report: { id: string; confusion: Record<string, Record<string, number>> };
  classes: {
    name: string;
    hits: number;
    total: number;
    rate: number | null;
    low: number;
    high: number;
  }[];
  balanced: { rate: number; low: number; high: number } | null;
  lines: string[];
}

const { rows } = readSpec<{ rows: Row[] }>('metric-recipes/class-rates.json');
const named = rows.map((row) => [row.name, row] as const);

describe('the rates of the summary, from the confusion of a report', () => {
  it.each(named)('%s', (_name, row) => {
    const { classes, balanced } = classRates(
      row.report.confusion,
      classesOf(recipeOf(row.report.id)),
    );
    expect(classes.map(({ name }) => name)).toEqual(row.classes.map(({ name }) => name));
    for (const [index, expected] of row.classes.entries()) {
      const found = classes[index];
      expect(found?.hits).toBe(expected.hits);
      expect(found?.total).toBe(expected.total);
      expect(found?.rate ?? null).toBe(expected.rate === null ? null : found?.rate);
      if (expected.rate !== null) expect(found?.rate).toBeCloseTo(expected.rate, 12);
      expect(found?.low).toBeCloseTo(expected.low, 12);
      expect(found?.high).toBeCloseTo(expected.high, 12);
    }
    if (row.balanced === null) {
      expect(balanced).toBeUndefined();
    } else {
      expect(balanced?.rate).toBeCloseTo(row.balanced.rate, 12);
      expect(balanced?.low).toBeCloseTo(row.balanced.low, 12);
      expect(balanced?.high).toBeCloseTo(row.balanced.high, 12);
    }
  });

  it('is the mean of two rates, with an interval that joins their Wilson intervals', () => {
    // 8 of 10 human passes and 9 of 10 human failures are found by the judge.
    const { classes, balanced } = classRates(
      { true: { true: 8, false: 2 }, false: { true: 1, false: 9 } },
      classesOf(recipeOf('faithfulness')),
    );
    expect(classes.map(({ name, rate }) => [name, rate])).toEqual([
      ['TPR', 0.8],
      ['TNR', 0.9],
    ]);
    const [pass, fail] = [wilson(8, 10), wilson(9, 10)];
    expect(balanced?.rate).toBeCloseTo(0.85, 12);
    expect(balanced?.low).toBeCloseTo(
      0.85 - Math.sqrt((0.8 - pass.low) ** 2 + (0.9 - fail.low) ** 2) / 2,
      12,
    );
    expect(balanced?.high).toBeCloseTo(
      0.85 + Math.sqrt((pass.high - 0.8) ** 2 + (fail.high - 0.9) ** 2) / 2,
      12,
    );
  });

  it('names the classes of a verdict recipe TPR and TNR, and those of another recipe by their labels', () => {
    expect(classesOf(recipeOf('faithfulness'))).toEqual([
      { name: 'TPR', key: 'true' },
      { name: 'TNR', key: 'false' },
    ]);
    expect(classesOf(recipeOf('preference')).map(({ name }) => name)).toEqual([
      'candidate',
      'baseline',
      'tie',
    ]);
  });
});

describe('the lines of the summary of a recipe', () => {
  it.each(named)('%s', (_name, row) => {
    expect(summaryLines(row.report as unknown as RecipeReport)).toEqual(row.lines);
  });

  it('rounds half up on the exact value, as the shared fixture pins with 5/16 and 1/16', () => {
    const tie = rows.find(({ name }) => name.startsWith('rates that tie'));
    expect(tie?.lines[1]).toContain('TPR 0.313 (');
    expect(tie?.lines[1]).toContain('TNR 0.063 (');
  });
});
