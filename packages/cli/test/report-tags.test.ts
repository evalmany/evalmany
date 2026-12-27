import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readHistory, summarizeHistory } from '../src/index.js';
import { UnsafeCount } from '../src/model/counts.js';
import { summarizeTags } from '../src/model/tags.js';
import type { CaseRecord } from '../src/read/types.js';
import { renderTags } from '../src/render/tags.js';
import { cli, withTempDir } from './helpers.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);

describe('report --tags', () => {
  it('writes to --out and nothing to stdout', async () => {
    await withTempDir('evalmany-tags-', async (dir) => {
      const out = join(dir, 'tags.md');
      const history = fileURLToPath(new URL('histories/head/head.jsonl', root));
      const { code, stdout } = await cli(
        'report',
        history,
        '--tags',
        'regression',
        '--format',
        'markdown',
        '--out',
        out,
      );
      expect([code, stdout]).toEqual([0, '']);
      expect(readFileSync(out, 'utf8')).toContain('| regression |');
    });
  });

  it('stops with the series named when the trial counts of a tag overflow', async () => {
    const { runs } = await readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]);
    const run = runs[0];
    const template = run?.cases[0];
    if (!(run && template)) throw new Error('missing run');
    const big = (caseId: string): CaseRecord => ({
      ...template,
      caseId,
      tags: ['rt:big'],
      outcome: 'pass',
      passes: Number.MAX_SAFE_INTEGER,
      failures: 0,
      errors: 0,
    });
    const summary = summarizeHistory([{ ...run, cases: [big('a'), big('b')] }]);
    expect(() => summarizeTags(summary, 'rt:')).toThrow(UnsafeCount);
    try {
      summarizeTags(summary, 'rt:');
    } catch (error) {
      expect((error as UnsafeCount).context).toContain(run.evalName);
    }
  });

  it('writes a lone surrogate of the prefix as a JSON escape in the title', () => {
    const title = renderTags({ prefix: 'rt:\ud83d', by: [], series: [] }, 'text').split('\n')[0];
    expect(title).toBe('Tags starting with "rt:\\ud83d"');
  });
});
