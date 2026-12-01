import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { compareRuns, readHistory } from '../src/index.js';
import { renderComparison } from '../src/render/comparison.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('fisher-interpretation.json', root), 'utf8')) as {
  note: string;
  kind: string;
};
it.each(['text', 'markdown'] as const)('conditions Fisher interpretation in %s', async (format) => {
  const runs = async (side: string) =>
    (
      await readHistory([fileURLToPath(new URL('fisher-repeat-' + side + '.jsonl', root))])
    ).runs.map((run) => ({ ...run, file: 'fisher-repeat-' + side + '.jsonl' }));
  const model = compareRuns(await runs('base'), await runs('head'));
  expect(model.failed).toBe(false);
  const text = renderComparison(model, format);
  expect(text).toContain(expected.note);
  expect(text).toContain(expected.kind);
  expect(text).toBe(
    readFileSync(new URL('expected/fisher-dependent-' + format + '.txt', root), 'utf8'),
  );
});
