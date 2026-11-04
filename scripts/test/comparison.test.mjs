import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  comparisonProblems,
  renderComparison,
  renderComparisonPage,
  updateComparison,
} from '../comparison.mjs';

// The same assertions run in the repository's Vitest gate and directly with node --test.
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');
const data = JSON.parse(
  readFileSync(new URL('../../docs/comparison.json', import.meta.url), 'utf8'),
);
const start = '<!-- comparison:start -->';
const end = '<!-- comparison:end -->';

test('rewrites only the comparison block and is idempotent', () => {
  const source = `# Before\n\n${start}\nold table\n${end}\n\n## After\n`;
  const updated = updateComparison(source, data);
  assert.ok(updated.startsWith(`# Before\n\n${start}\n`));
  assert.ok(updated.endsWith(`${end}\n\n## After\n`));
  assert.ok(!updated.includes('old table'));
  assert.ok(updated.includes('promptfoo'));
  assert.ok(updated.includes('<details>'));
  assert.equal(updateComparison(updated, data), updated);
});

test('renders unverified values in the summary and source table', () => {
  const unverified = structuredClone(data);
  unverified.tools[0].facts.runner.verified = false;
  const value = `${unverified.tools[0].facts.runner.value} (unverified)`;
  assert.ok(renderComparison(unverified).includes(value));
  const page = renderComparisonPage(unverified);
  assert.ok(page.includes(value));
  assert.ok(page.includes(unverified.tools[0].facts.runner.source));
});

test('detects stale README blocks and full pages without rewriting either', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-comparison-test-'));
  try {
    const readme = join(dir, 'README.md');
    const page = join(dir, 'comparison.md');
    const source = `${start}\nold\n${end}\n`;
    writeFileSync(readme, source);
    writeFileSync(page, 'old page\n');
    const problems = comparisonProblems({ data, readme, page });
    assert.equal(problems.length, 2);
    assert.ok(problems.some((problem) => problem.includes('README.md')));
    assert.ok(problems.some((problem) => problem.includes('comparison.md')));
    assert.equal(readFileSync(readme, 'utf8'), source);
    writeFileSync(readme, updateComparison(source, data));
    writeFileSync(page, renderComparisonPage(data));
    assert.deepEqual(comparisonProblems({ data, readme, page }), []);
    rmSync(page);
    assert.equal(comparisonProblems({ data, readme, page }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects absent, duplicate, reversed and incomplete markers', () => {
  for (const source of ['none', start, end, `${end}\n${start}`, `${start}\n${start}\n${end}`]) {
    assert.throws(() => updateComparison(source, data), /comparison.*marker/i);
  }
});

test('every tool and fact has dated evidence, and the full page shows it', () => {
  const page = renderComparisonPage(data);
  assert.equal(data.tools.length, 11);
  for (const tool of data.tools) {
    for (const key of [
      'version',
      'vitestPeer',
      'dependencies',
      'installPackages',
      'runner',
      'repeat',
      'outcome',
      'history',
      'hosted',
      'languages',
    ]) {
      assert.ok(Object.hasOwn(tool.facts, key), `${tool.name}: ${key}`);
    }
    for (const fact of Object.values(tool.facts)) {
      assert.match(fact.source, /^https:\/\//);
      assert.match(fact.retrieved, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(typeof fact.verified, 'boolean');
      assert.ok(fact.method.length > 0);
      assert.ok(page.includes(fact.source));
      assert.ok(page.includes(fact.retrieved));
    }
  }
});
