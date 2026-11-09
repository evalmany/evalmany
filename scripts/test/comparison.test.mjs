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
const pullLink = /^https:\/\/github\.com\/lzehrung\/trialkit\/pull\/\d+$/;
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

// The cells of a Markdown table row.
const cells = (line) =>
  line
    .split('|')
    .slice(1, -1)
    .map((part) => part.trim());

/** The tables of a matrix, each with the sub-heading above it and the cells of its rows. */
function matrixTables(page, tool = 'DeepEval') {
  const [, rest] = page.split(`\n## Feature matrix against ${tool}\n`);
  const [section] = rest.split(`\n### Evidence for the matrix against ${tool}\n`);
  const tables = [];
  let heading;
  for (const line of section.split('\n')) {
    if (line.startsWith('### ')) {
      heading = line.slice('### '.length);
    } else if (line.startsWith('| Feature ')) {
      tables.push({ heading, rows: [] });
      heading = undefined;
    } else if (line.startsWith('| ') && !/^\|[-| ]+\|$/.test(line)) {
      tables.at(-1).rows.push(cells(line));
    }
  }
  return tables;
}

test('the matrix shows each row with its status, plan and unverified marks', () => {
  const changed = structuredClone(data);
  const rows = changed.features.DeepEval;
  rows.faithfulness.plan = 'https://github.com/lzehrung/trialkit/issues/1';
  rows.localTrace.plan = 'planned';
  const label = (row) => {
    if (row.plan === undefined) return row.status;
    return `${row.status} (${row.plan.startsWith('https://') ? `[planned](${row.plan})` : row.plan})`;
  };
  const body = matrixTables(renderComparisonPage(changed)).flatMap((matrix) => matrix.rows);
  const expected = Object.values(rows);
  assert.equal(body.length, expected.length);
  for (const [index, row] of expected.entries()) {
    const [feature, tool, trialkit, status] = body[index];
    assert.equal(feature, row.feature);
    assert.equal(status, label(row));
    assert.ok(tool.includes(row.tool.value) && tool.includes(`[source](${row.tool.source})`));
    assert.ok(trialkit.includes(row.trialkit.value));
    assert.equal(tool.includes('(unverified)'), !row.tool.verified, row.feature);
    assert.equal(trialkit.includes('(unverified)'), !row.trialkit.verified, row.feature);
  }
});

test('a group becomes a sub-heading above its own table, and a change of group starts a new one', () => {
  const changed = structuredClone(data);
  const picked = Object.values(changed.features.DeepEval).slice(0, 6);
  const groups = ['First', 'First', 'Second', 'First', undefined, undefined];
  for (const [index, row] of picked.entries()) {
    if (groups[index] === undefined) delete row.group;
    else row.group = groups[index];
  }
  changed.features.DeepEval = Object.fromEntries(picked.map((row, index) => [`row${index}`, row]));
  const [a, b, c, d, e, f] = picked.map(({ feature }) => feature);
  const shown = (page) =>
    matrixTables(page).map(({ heading, rows }) => ({ heading, features: rows.map(([x]) => x) }));
  assert.deepEqual(shown(renderComparisonPage(changed)), [
    { heading: 'First', features: [a, b] },
    { heading: 'Second', features: [c] },
    { heading: 'First', features: [d] },
    { heading: undefined, features: [e, f] },
  ]);
  for (const row of picked) delete row.group;
  assert.deepEqual(shown(renderComparisonPage(changed)), [
    { heading: undefined, features: [a, b, c, d, e, f] },
  ]);
});

test('a matrix with groups gives every row one, and each group is one run of rows', () => {
  let grouped = 0;
  for (const [tool, rows] of Object.entries(data.features)) {
    const groups = Object.values(rows).map(({ group }) => group);
    if (groups.every((group) => group === undefined)) continue;
    grouped += 1;
    assert.ok(
      groups.every((group) => typeof group === 'string' && group.length > 0),
      `${tool}: a row has no group`,
    );
    const runs = groups.filter((group, index) => group !== groups[index - 1]);
    assert.equal(new Set(runs).size, runs.length, `${tool}: a group restarts after another group`);
  }
  assert.ok(grouped > 0);
});

test('every gap of the DeepEval matrix links the issue that plans it', () => {
  const gaps = Object.entries(data.features.DeepEval).filter(([, row]) => row.status === 'gap');
  assert.ok(gaps.length > 0);
  for (const [key, row] of gaps) {
    assert.match(row.plan, /^https:\/\/github\.com\/lzehrung\/trialkit\/issues\/\d+$/, key);
  }
});

const isPending = (fact) => /\bpending\b/i.test(fact.value);
const citesPull = (fact) => [fact.source, ...(fact.also ?? [])].some((url) => pullLink.test(url));

/** What the matrix promises about a fact whose wording says that its work is pending. */
function pendingProblems(entries) {
  const problems = [];
  for (const { tool, key, row } of entries) {
    if (!isPending(row.trialkit)) continue;
    const where = `${tool}.${key}`;
    if (row.status !== 'gap') problems.push(`${where}: names a pending recipe and is no gap`);
    if (!citesPull(row.trialkit)) {
      problems.push(`${where}: names a pending recipe and cites no pull request`);
    }
    if (row.trialkit.verified !== false) {
      problems.push(`${where}: names a pending recipe and is verified`);
    }
  }
  return problems;
}

test('a fact that names pending work is a gap, cites its pull request and stays unverified', () => {
  assert.deepEqual(pendingProblems(features), []);
  // No row is pending once its recipe merges, so each rule is shown on a changed copy of a row.
  const pullRequest = 'https://github.com/lzehrung/trialkit/pull/64';
  const gap = features.find(({ row }) => row.status === 'gap');
  const parity = features.find(({ row }) => row.status === 'parity');
  const problems = ({ row }, ...changes) => {
    const copy = structuredClone(row);
    for (const change of changes) change(copy.trialkit);
    return pendingProblems([{ tool: 'tool', key: 'row', row: copy }]);
  };
  const pending = (fact) => {
    fact.value = `${fact.value}. A pending recipe is not merged`;
  };
  const pulled = (fact) => {
    fact.also = [...(fact.also ?? []), pullRequest];
  };
  const unverified = (fact) => {
    fact.verified = false;
  };
  assert.equal(problems(gap, pending, pulled, unverified).length, 0, 'a valid pending fact');
  assert.equal(problems(parity, pending, pulled, unverified).length, 1, 'no gap');
  assert.equal(problems(gap, pending, unverified).length, 1, 'no pull request');
  assert.equal(problems(gap, pending, pulled).length, 1, 'a verified fact');
  // The pull request does not make a fact pending: a verified fact may cite a merged one.
  assert.equal(
    problems(parity, pulled).length,
    0,
    'a verified fact that cites a merged pull request',
  );
  assert.equal(problems(parity, pulled, unverified).length, 0);
});

test('the README block links the matrix and counts the statuses and gaps', () => {
  const block = renderComparison(data);
  const rows = Object.values(data.features.DeepEval);
  const count = (wanted) => rows.filter(({ status }) => status === wanted).length;
  assert.ok(renderComparisonPage(data).includes('\n## Feature matrix against DeepEval\n'));
  assert.ok(block.includes('](docs/comparison.md#feature-matrix-against-deepeval)'));
  assert.ok(block.includes(`${rows.length} features`));
  assert.ok(block.includes(`ahead on ${count('ahead')} and at parity on ${count('parity')}.`));
  assert.ok(block.includes(`It leaves ${count('out of scope')} out of scope.`));
  assert.ok(block.includes(`behind on ${count('gap')}, each with a plan`));
});

test('the README line names the gaps by group, or by feature when a gap has no group', () => {
  const changed = structuredClone(data);
  const make = (feature, status, group) => {
    const { plan: _plan, ...row } = structuredClone(Object.values(data.features.DeepEval)[0]);
    return { ...row, feature, status, group, ...(status === 'gap' ? { plan: 'planned' } : {}) };
  };
  changed.features.DeepEval = {
    a: make('Alpha', 'gap', 'First'),
    b: make('Beta', 'gap', 'First'),
    c: make('Gamma', 'gap', 'Second'),
    d: make('Delta', 'parity', 'Second'),
    e: make('Epsilon', 'out of scope', 'Second'),
  };
  assert.ok(
    renderComparison(changed).includes(
      '5 features with sources. trialkit is ahead on 0 and at parity on 1. It is behind on 3, each with a plan. By group: First (2); Second (1). It leaves 1 out of scope.',
    ),
  );
  delete changed.features.DeepEval.b.group;
  assert.ok(
    renderComparison(changed).includes(
      'It is behind on 3, each with a plan: Alpha; Beta; Gamma. It leaves 1 out of scope.',
    ),
  );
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

/** A trialkit fact cites a file of this repository as its source. A pull request is extra evidence. */
function linkProblems(where, fact) {
  const problems = [];
  if (!repoLink.test(fact.source))
    problems.push(`${where}: the source is no file of this repository`);
  for (const url of fact.also ?? []) {
    if (!(repoLink.test(url) || pullLink.test(url))) {
      problems.push(`${where}: ${url} is no file of this repository and no pull request`);
    }
  }
  return problems;
}

test('a trialkit fact cites a file of this repository, and a pull request is extra evidence only', () => {
  const found = features.flatMap(({ tool, key, row }) =>
    linkProblems(`${tool}.${key}`, row.trialkit),
  );
  assert.deepEqual(found, []);
  const file = 'https://github.com/lzehrung/trialkit/blob/main/docs/guide.md';
  const pull = 'https://github.com/lzehrung/trialkit/pull/64';
  assert.deepEqual(linkProblems('fact', { source: file, also: [pull] }), []);
  assert.equal(linkProblems('fact', { source: pull, also: [file] }).length, 1);
  assert.equal(linkProblems('fact', { source: pull }).length, 1);
  const wrong = { source: file, also: [`${pull}/files`, 'https://example.com'] };
  assert.equal(linkProblems('fact', wrong).length, 2);
});

test('the repository links of the trialkit evidence name existing files and headings', () => {
  const trialkit = data.tools.find(({ name }) => name === 'trialkit');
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
