import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { inputHash, selectedDatasetHash } from '../src/case-hash.js';
import type { JsonObject } from '../src/protocol.js';
import { normalizeCases } from '../src/value-diff.js';

const dataset = JSON.parse(
  await readFile(new URL('../../../spec/fixtures/dataset-hash.json', import.meta.url), 'utf8'),
) as {
  dataset: { cases: JsonObject[] };
  hash: string;
  nullFields: { dataset: { cases: JsonObject[] }; hash: string };
};
const inputs = JSON.parse(
  await readFile(new URL('../../../spec/fixtures/input-hash.json', import.meta.url), 'utf8'),
) as { cases: { why: string; input: unknown; inputHash: string }[] };

it('matches the shared dataset hash, including empty optional fields', () => {
  expect(selectedDatasetHash(normalizeCases(dataset.dataset.cases))).toBe(dataset.hash);
  expect(selectedDatasetHash(normalizeCases(dataset.nullFields.dataset.cases))).toBe(
    dataset.nullFields.hash,
  );
});

it.each(inputs.cases)(
  'matches the shared input hash for $why',
  ({ input, inputHash: expected }) => {
    expect(inputHash(input)).toBe(expected);
  },
);
