import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toJson } from '../src/commands/output.js';
import type { Comparison, EvalComparison, GateRule, NotCompared } from '../src/model/types.js';
import {
  failureText,
  idsText,
  notComparedText,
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
      expect(failureText(evaluation as EvalComparison, gate)).toBe(expected);
    },
  );

  it('partitions removed cases and lost verdicts in linear work without reordering', () => {
    const row = fixtures.regressionTexts.find(({ name }) => name === 'removed-and-lost');
    if (!row) throw new Error('missing removed-and-lost fixture');
    const { gate } = row;
    const evaluation = row.evaluation as EvalComparison;
    if (!evaluation.failure) throw new Error('missing removal failure in fixture');
    const failure = evaluation.failure;

    function readsAtSize(size: number): number {
      const ids = Array.from({ length: size }, (_, i) => size - i);
      const absent = ids.map((id) => `removed-${id}`);
      const lost = ids.map((id) => `lost-${id}`);
      const removed = ids.flatMap((id) => [`removed-${id}`, `lost-${id}`]);
      let reads = 0;
      const onlyBase = new Proxy(absent.toReversed(), {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads++;
          return Reflect.get(target, property, receiver);
        },
      });
      const text = failureText(
        {
          ...evaluation,
          failure: { ...failure, removed },
          cases: { ...evaluation.cases, onlyBase },
        },
        gate,
      );
      expect(text).toBe(
        `${size} cases tagged regression removed (${idsText(absent)}); ${size} cases tagged regression lost their verdict (${idsText(lost)})`,
      );
      return reads;
    }

    const small = readsAtSize(64);
    const large = readsAtSize(128);
    expect(
      large,
      `indexed reads for 64/128 cases of each kind: ${small}/${large}`,
    ).toBeLessThanOrEqual(2 * small + 1);
    expect(small).toBeLessThanOrEqual(64);
    expect(large).toBeLessThanOrEqual(128);
  });

  it.each(fixtures.notComparedTexts)('says why a series was not compared: $name', (row) => {
    expect(notComparedText(row.series)).toBe(row.expected);
  });

  it.each(fixtures.idsTexts)('lists the first ids: $name', ({ ids, expected }) => {
    expect(idsText(ids)).toBe(expected);
  });
});
