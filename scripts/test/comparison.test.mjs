import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  comparisonProblems,
  featureStatuses,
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
const repoRoot = new URL('../../', import.meta.url);
const repoLink = /^https:\/\/github\.com\/lzehrung\/trialkit\/blob\/main\/([^#]+)(?:#(.+))?$/;
const features = Object.entries(data.features).flatMap(([tool, rows]) =>
  Object.entries(rows).map(([key, row]) => ({ tool, key, row })),
);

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

test('does not present an unverified summary as an established fact', () => {
  const unverified = structuredClone(data);
  const runner = unverified.tools[0].facts.runner;
  runner.verified = false;
  runner.short = 'Unsupported runner claim';
  const summary = renderComparison(unverified);
  const row = summary.split('\n').find((line) => line.startsWith('| promptfoo '));
  assert.ok(row.includes('?'));
  assert.ok(!row.includes(runner.short));
  const page = renderComparisonPage(unverified);
  assert.ok(page.includes(`${runner.value} (unverified)`));
  assert.ok(page.includes(runner.source));
});

test('puts the bold trialkit entry first without dropping other tools', () => {
  const rows = renderComparison(data)
    .split('\n')
    .filter((line) => line.startsWith('| '));
  const body = rows.slice(2);
  assert.match(body[0], /^\| \*\*trialkit\*\* /);
  assert.ok(
    body[0]
      .split('|')
      .slice(1, -1)
      .every((value) => /^\s*\*\*.+\*\*\s*$/.test(value)),
  );
  for (const { name } of data.tools) {
    assert.equal(
      body.filter((row) => row.includes(` ${name} `) || row.includes(`**${name}**`)).length,
      1,
    );
  }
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

// GitHub's anchor for a heading, with fenced code skipped so that a shell comment is no heading.
const anchorOf = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replaceAll(' ', '-');
function headingAnchors(path) {
  const anchors = new Set();
  let fenced = false;
  for (const line of readFileSync(new URL(path, repoRoot), 'utf8').split(/\r?\n/)) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^#{1,6} +(.+?) *$/.exec(line);
    if (heading) anchors.add(anchorOf(heading[1]));
  }
  return anchors;
}

test('every feature row has dated evidence on both sides, and the page shows it', () => {
  const page = renderComparisonPage(data);
  assert.ok(features.length > 0);
  for (const [tool, rows] of Object.entries(data.features)) {
    assert.ok(
      data.tools.some(({ name }) => name === tool),
      `${tool}: not a tool`,
    );
    const labels = Object.values(rows).map(({ feature }) => feature);
    assert.equal(new Set(labels).size, labels.length, `${tool}: a feature appears twice`);
  }
  for (const { tool, key, row } of features) {
    const where = `${tool}.${key}`;
    assert.ok(row.feature.length > 0 && page.includes(row.feature), where);
    for (const fact of [row.tool, row.trialkit]) {
      for (const url of [fact.source, ...(fact.also ?? [])]) {
        assert.match(url, /^https:\/\//, where);
        assert.ok(page.includes(url), `${where}: the page lacks ${url}`);
      }
      assert.match(fact.retrieved, /^\d{4}-\d{2}-\d{2}$/, where);
      assert.equal(typeof fact.verified, 'boolean', where);
      assert.ok(fact.value.length > 0 && fact.method.length > 0, where);
      assert.ok(page.includes(fact.retrieved), where);
    }
  }
});

test('every feature row has a valid status, and only a gap has a plan', () => {
  for (const { tool, key, row } of features) {
    const where = `${tool}.${key}`;
    assert.ok(featureStatuses.includes(row.status), `${where}: status ${row.status}`);
    if (row.status === 'gap') {
      assert.equal(typeof row.plan, 'string', `${where}: a gap needs a plan`);
      assert.match(row.plan, /^(planned|https:\/\/\S+)$/, `${where}: a plan is a link or planned`);
    } else {
      assert.equal(row.plan, undefined, `${where}: only a gap has a plan`);
    }
  }
});

test('the matrix shows each row with its status, plan and unverified marks', () => {
  const changed = structuredClone(data);
  const rows = changed.features.DeepEval;
  rows.metrics.plan = 'https://github.com/lzehrung/trialkit/issues/1';
  rows.localTrace.plan = 'planned';
  const label = (row) => {
    if (row.plan === undefined) return row.status;
    return `${row.status} (${row.plan.startsWith('https://') ? `[planned](${row.plan})` : row.plan})`;
  };
  const cells = (line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((part) => part.trim());
  const body = renderComparisonPage(changed)
    .split('\n')
    .filter((line) => line.startsWith('| ') && cells(line).length === 4)
    .slice(2);
  const expected = Object.values(rows);
  assert.equal(body.length, expected.length);
  for (const [index, row] of expected.entries()) {
    const [feature, tool, trialkit, status] = cells(body[index]);
    assert.equal(feature, row.feature);
    assert.equal(status, label(row));
    assert.ok(tool.includes(row.tool.value) && tool.includes(`[source](${row.tool.source})`));
    assert.ok(trialkit.includes(row.trialkit.value));
    assert.equal(tool.includes('(unverified)'), !row.tool.verified, row.feature);
    assert.equal(trialkit.includes('(unverified)'), !row.trialkit.verified, row.feature);
  }
});

test('the README block links the matrix and names the gaps', () => {
  const block = renderComparison(data);
  const rows = Object.values(data.features.DeepEval);
  const count = (wanted) => rows.filter(({ status }) => status === wanted).length;
  const gaps = rows.filter(({ status }) => status === 'gap').map(({ feature }) => feature);
  assert.ok(renderComparisonPage(data).includes('\n## Feature matrix against DeepEval\n'));
  assert.ok(block.includes('](docs/comparison.md#feature-matrix-against-deepeval)'));
  assert.ok(block.includes(`${rows.length} features`));
  assert.ok(block.includes(`ahead on ${count('ahead')} and at parity on ${count('parity')}.`));
  assert.ok(block.includes(`It leaves ${count('out of scope')} out of scope.`));
  assert.ok(block.includes(`behind on ${gaps.length}, each with a plan: ${gaps.join('; ')}.`));
});

test('other tools get their own matrix and README line, linked by the heading anchor', () => {
  const changed = structuredClone(data);
  const anchors = {
    DeepEval: 'deepeval',
    promptfoo: 'promptfoo',
    'Arize Phoenix': 'arize-phoenix',
    'vitest-evals': 'vitest-evals',
    'evalite 1.0': 'evalite-10',
  };
  for (const name of Object.keys(anchors).slice(1)) {
    changed.features[name] = { first: structuredClone(Object.values(data.features.DeepEval)[0]) };
  }
  const page = renderComparisonPage(changed);
  const block = renderComparison(changed);
  for (const [name, anchor] of Object.entries(anchors)) {
    assert.ok(page.includes(`\n## Feature matrix against ${name}\n`), name);
    assert.ok(block.includes(`](docs/comparison.md#feature-matrix-against-${anchor})`), name);
  }
});

test('the footprint rows quote the versions and counts of the tool facts', () => {
  for (const [name, rows] of Object.entries(data.features)) {
    const { facts } = data.tools.find((tool) => tool.name === name);
    if (rows.npmFootprint) {
      assert.equal(rows.npmFootprint.tool.source, facts.version.source);
      for (const fact of [facts.version, facts.dependencies, facts.installPackages]) {
        assert.ok(
          rows.npmFootprint.tool.value.includes(String(fact.value)),
          `${name}: ${fact.value}`,
        );
      }
    }
    if (rows.pypiFootprint) {
      assert.equal(rows.pypiFootprint.tool.source, facts.pypiVersion.source);
      assert.ok(rows.pypiFootprint.tool.value.includes(facts.pypiVersion.value), name);
    }
  }
});

test('the repository links of the trialkit evidence name existing files and headings', () => {
  const trialkit = data.tools.find(({ name }) => name === 'trialkit');
  for (const { tool, key, row } of features) {
    for (const url of [row.trialkit.source, ...(row.trialkit.also ?? [])]) {
      assert.match(
        url,
        repoLink,
        `${tool}.${key}: a trialkit fact links a file of this repository`,
      );
    }
  }
  const urls = [
    ...Object.values(trialkit.facts).map(({ source }) => source),
    ...features.flatMap(({ row }) => [row.trialkit.source, ...(row.trialkit.also ?? [])]),
    ...features.flatMap(({ row }) => (row.plan === undefined ? [] : [row.plan])),
  ];
  for (const url of urls) {
    const link = repoLink.exec(url);
    if (link === null) continue;
    const [, path, hash] = link;
    assert.ok(existsSync(new URL(path, repoRoot)), `${url}: no such file`);
    if (hash !== undefined) assert.ok(headingAnchors(path).has(hash), `${url}: no such heading`);
  }
});
