import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { BASE, SITE_URL } from '../../site/scripts/repo.mjs';
import {
  comparisonProblems,
  featureStatuses,
  installBasisProblems,
  renderChecklistPage,
  renderComparison,
  renderComparisonPage,
  renderComparisonPages,
  updateComparison,
} from '../comparison.mjs';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();
const data = JSON.parse(
  readFileSync(new URL('../../docs/comparison.json', import.meta.url), 'utf8'),
);
const start = '<!-- comparison:start -->';
const end = '<!-- comparison:end -->';
const repoRoot = new URL('../../', import.meta.url);
const repoLink = /^https:\/\/github\.com\/evalmany\/evalmany\/blob\/main\/([^#]+)(?:#(.+))?$/;
const pullLink = /^https:\/\/github\.com\/evalmany\/evalmany\/pull\/\d+$/;
const publicUrl = `${SITE_URL}${BASE}`;

// `features` holds the matrices of the comparison page, and `checklists` the rows of the checklist pages.
const sections = ['features', 'checklists'];
const allRows = sections.flatMap((section) =>
  Object.entries(data[section]).flatMap(([tool, entries]) =>
    Object.entries(entries).map(([key, row]) => ({ section, tool, key, row })),
  ),
);
const renderedPages = {
  features: renderComparisonPage(data),
  checklists: renderChecklistPage(data, 'DeepEval'),
};

test('rewrites only the comparison block and is idempotent', () => {
  const source = `# Before\n\n${start}\nold table\n${end}\n\n## After\n`;
  const updated = updateComparison(source, data);
  assert.ok(updated.startsWith(`# Before\n\n${start}\n`));
  assert.ok(updated.endsWith(`${end}\n\n## After\n`));
  assert.ok(!updated.includes('old table'));
  assert.ok(updated.includes('promptfoo'));
  assert.ok(updated.includes('/comparison/deepeval-checklist/'));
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

test('puts the bold evalmany entry first without dropping other tools', () => {
  const rows = renderComparison(data)
    .split('\n')
    .filter((line) => line.startsWith('| '));
  const body = rows.slice(2);
  assert.match(body[0], /^\| \*\*evalmany\*\* /);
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

test('detects a stale README block without rewriting it', () => {
  const dir = scratch('evalmany-comparison-test-');
  const readme = join(dir, 'README.md');
  const source = `${start}\nold\n${end}\n`;
  writeFileSync(readme, source);
  const problems = comparisonProblems({ data, readme });
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes('README.md'));
  assert.equal(readFileSync(readme, 'utf8'), source);
  writeFileSync(readme, updateComparison(source, data));
  assert.deepEqual(comparisonProblems({ data, readme }), []);
  writeFileSync(readme, 'no markers\n');
  assert.match(comparisonProblems({ data, readme })[0], /comparison markers/);
});

test('rejects absent, duplicate, reversed and incomplete markers', () => {
  for (const source of ['none', start, end, `${end}\n${start}`, `${start}\n${start}\n${end}`]) {
    assert.throws(() => updateComparison(source, data), /comparison.*marker/i);
  }
});

test('the README block follows the README rule: a lead, the table and at most three bullets', () => {
  const block = renderComparison(data);
  const lines = block.split('\n');
  assert.ok(lines.filter((line) => line.startsWith('- ')).length <= 3);
  assert.ok(!block.includes('<details>'));
  assert.ok(lines.length <= 30, `${lines.length} lines`);
});

test('the pages are the comparison and one checklist for each tool in checklists', () => {
  assert.deepEqual(
    renderComparisonPages(data).map(({ route, label }) => [route, label]),
    [
      ['comparison', 'Tool comparison'],
      ['comparison/deepeval-checklist', 'DeepEval metric checklist'],
    ],
  );
  const [main, checklist] = renderComparisonPages(data);
  assert.equal(main.markdown, renderedPages.features);
  assert.equal(checklist.markdown, renderedPages.checklists);
  assert.match(main.markdown, /^# Tool comparison\n/);
  assert.match(checklist.markdown, /^# DeepEval metric checklist\n/);
});

test('data with no tool and no row still makes the comparison page', () => {
  const empty = {
    snapshot: '2026-01-01',
    notes: [],
    tools: [],
    checklistNotes: {},
    checklists: {},
    features: {},
  };
  assert.deepEqual(
    renderComparisonPages(empty).map(({ route }) => route),
    ['comparison'],
  );
  assert.match(renderComparisonPage(empty), /^# Tool comparison\n/);
  assert.doesNotMatch(renderComparisonPage(empty), /^## Detailed comparison$/m);
});

test('every tool and fact has dated evidence, and the comparison page shows it', () => {
  const page = renderedPages.features;
  for (const tool of data.tools) {
    for (const key of [
      'version',
      'vitestPeer',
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
const headingsOfText = (text) => {
  const headings = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6}) +(.+?) *$/.exec(line);
    if (heading) headings.push([heading[1].length, heading[2]]);
  }
  return headings;
};
const anchorsOfText = (text) =>
  new Set(headingsOfText(text).map(([, heading]) => anchorOf(heading)));
const headingAnchors = (path) => anchorsOfText(readFileSync(new URL(path, repoRoot), 'utf8'));

test('every feature row has dated evidence on both sides, and its page shows it', () => {
  assert.ok(allRows.length > 0);
  for (const section of sections) {
    for (const tool of Object.keys(data[section])) {
      assert.ok(
        data.tools.some(({ name }) => name === tool),
        `${section}.${tool}: not a tool`,
      );
    }
  }
  for (const tool of new Set(allRows.map((entry) => entry.tool))) {
    const labels = allRows.filter((entry) => entry.tool === tool).map(({ row }) => row.feature);
    assert.equal(new Set(labels).size, labels.length, `${tool}: a feature appears twice`);
  }
  for (const { section, tool, key, row } of allRows) {
    const where = `${section}.${tool}.${key}`;
    const page = renderedPages[section];
    assert.ok(row.feature.length > 0 && page.includes(row.feature), where);
    for (const fact of [row.tool, row.evalmany]) {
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
  for (const { section, tool, key, row } of allRows) {
    const where = `${section}.${tool}.${key}`;
    assert.ok(featureStatuses.includes(row.status), `${where}: status ${row.status}`);
    if (row.status === 'gap') {
      assert.equal(typeof row.plan, 'string', `${where}: a gap needs a plan`);
      assert.match(row.plan, /^(planned|https:\/\/\S+)$/, `${where}: a plan is a link or planned`);
    } else {
      assert.equal(row.plan, undefined, `${where}: only a gap has a plan`);
    }
  }
});

test('says that Jev hybrid mode was tested and removed, and links the evidence', () => {
  const { jevModes, jevHybrid } = data.checklists.DeepEval;
  assert.doesNotMatch(jevModes.feature, /hybrid/i);
  assert.equal(jevHybrid.status, 'out of scope');
  assert.match(jevHybrid.evalmany.value, /^Not provided: tested and removed\./);
  for (const file of ['results/README.md', 'results/wave3.json']) {
    const url = `https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/${file}`;
    assert.ok(
      [jevHybrid.evalmany.source, ...(jevHybrid.evalmany.also ?? [])].some((link) =>
        link.startsWith(url),
      ),
      file,
    );
  }
});

test('scopes responsiveness and reliability parity to the local exchange definitions', () => {
  const { agentResponsiveness, voiceReliability } = data.checklists.DeepEval;
  for (const row of [agentResponsiveness, voiceReliability]) {
    assert.equal(row.status, 'parity');
    assert.match(row.evalmany.value, /uncalibrated/i);
    assert.match(row.evalmany.value, /eligible exchanges/);
  }
  assert.match(agentResponsiveness.evalmany.value, /missing.*silent.*unexpected.*exact-repeat/);
  assert.match(agentResponsiveness.evalmany.value, /no decision client/);
  assert.match(voiceReliability.evalmany.value, /not a mean/);
});

// The cells of a Markdown table row.
const cells = (line) =>
  line
    .split('|')
    .slice(1, -1)
    .map((part) => part.trim());

/**
 * The tables of a matrix, each with the sub-heading above it (a line that starts with `mark`), its
 * head cells and the cells of its rows. The matrix ends where `to` starts, and starts after `from`
 * if there is one.
 */
function tablesBetween(page, { from, to, mark }) {
  const [, rest] = from === undefined ? ['', page] : page.split(from);
  const [section] = rest.split(to);
  const tables = [];
  let heading;
  for (const line of section.split('\n')) {
    if (line.startsWith(mark)) {
      heading = line.slice(mark.length);
    } else if (line.startsWith('| Feature ')) {
      tables.push({ heading, head: cells(line), rows: [] });
      heading = undefined;
    } else if (line.startsWith('| ') && !/^\|[-| ]+\|$/.test(line)) {
      tables.at(-1).rows.push(cells(line));
    }
  }
  return tables;
}

/** The matrix of the comparison page and the matrix of the checklist page, with how each is made. */
const matrices = [
  {
    section: 'features',
    render: renderComparisonPage,
    tables: (page, tool = 'DeepEval') =>
      tablesBetween(page, {
        from: `\n### ${tool}: features\n`,
        to: `\n### ${tool}: evidence\n`,
        mark: '#### ',
      }),
  },
  {
    section: 'checklists',
    render: (changed) => renderChecklistPage(changed, 'DeepEval'),
    tables: (page, tool = 'DeepEval') =>
      tablesBetween(page, { to: `\n## Evidence for the ${tool} metric checklist\n`, mark: '## ' }),
  },
];

test('the metric rows are on the checklist page, and the other rows on the comparison page', () => {
  const labels = (entries) => Object.values(entries).map(({ feature }) => feature);
  const [matrix, checklist] = matrices;
  const shown = ({ tables, section }) =>
    tables(renderedPages[section]).flatMap(({ rows }) => rows.map(([feature]) => feature));
  assert.deepEqual(shown(matrix), labels(data.features.DeepEval));
  assert.deepEqual(shown(checklist), labels(data.checklists.DeepEval));
  assert.ok(shown(matrix).length > 0 && shown(checklist).length > shown(matrix).length);
});

test('a matrix shows each row with its status, plan and unverified marks', () => {
  const changed = structuredClone(data);
  changed.checklists.DeepEval.faithfulness.plan = 'https://github.com/evalmany/evalmany/issues/1';
  changed.features.DeepEval.localTrace.plan = 'planned';
  const label = (row) => {
    if (row.plan === undefined) return row.status;
    return `${row.status} (${row.plan.startsWith('https://') ? `[planned](${row.plan})` : row.plan})`;
  };
  for (const { section, render, tables } of matrices) {
    const found = tables(render(changed));
    // The status comes second, so that a reader sees the verdict before the long claims.
    for (const { head } of found) {
      assert.deepEqual(head, ['Feature', 'Status', 'DeepEval', 'evalmany'], section);
    }
    const body = found.flatMap((matrix) => matrix.rows);
    const expected = Object.values(changed[section].DeepEval);
    assert.equal(body.length, expected.length, section);
    for (const [index, row] of expected.entries()) {
      const [feature, status, tool, evalmany] = body[index];
      assert.equal(feature, row.feature);
      assert.equal(status, label(row));
      assert.ok(tool.includes(row.tool.value) && tool.includes(`[source](${row.tool.source})`));
      assert.ok(evalmany.includes(row.evalmany.value));
      assert.equal(tool.includes('(unverified)'), !row.tool.verified, row.feature);
      assert.equal(evalmany.includes('(unverified)'), !row.evalmany.verified, row.feature);
    }
  }
});

test('a group becomes a sub-heading above its own table, and a change of group starts a new one', () => {
  const groups = ['First', 'First', 'Second', 'First', undefined, undefined];
  for (const { section, render, tables } of matrices) {
    const changed = structuredClone(data);
    const picked = Object.values(changed[section].DeepEval).slice(0, 6);
    for (const [index, row] of picked.entries()) {
      if (groups[index] === undefined) delete row.group;
      else row.group = groups[index];
    }
    changed[section].DeepEval = Object.fromEntries(
      picked.map((row, index) => [`row${index}`, row]),
    );
    const [a, b, c, d, e, f] = picked.map(({ feature }) => feature);
    const shown = (page) =>
      tables(page).map(({ heading, rows }) => ({ heading, features: rows.map(([x]) => x) }));
    assert.deepEqual(
      shown(render(changed)),
      [
        { heading: 'First', features: [a, b] },
        { heading: 'Second', features: [c] },
        { heading: 'First', features: [d] },
        { heading: undefined, features: [e, f] },
      ],
      section,
    );
    for (const row of picked) delete row.group;
    assert.deepEqual(
      shown(render(changed)),
      [{ heading: undefined, features: [a, b, c, d, e, f] }],
      section,
    );
  }
});

test('a matrix with groups gives every row one, and each group is one run of rows', () => {
  let grouped = 0;
  for (const section of sections) {
    for (const [tool, entries] of Object.entries(data[section])) {
      const groups = Object.values(entries).map(({ group }) => group);
      if (groups.every((group) => group === undefined)) continue;
      grouped += 1;
      assert.ok(
        groups.every((group) => typeof group === 'string' && group.length > 0),
        `${section}.${tool}: a row has no group`,
      );
      const runs = groups.filter((group, index) => group !== groups[index - 1]);
      assert.equal(
        new Set(runs).size,
        runs.length,
        `${section}.${tool}: a group restarts after another group`,
      );
    }
  }
  assert.ok(grouped > 1);
});

test('every gap links the issue that plans it', () => {
  const checkGap = ({ section, key, row }) =>
    assert.match(
      row.plan ?? '',
      /^https:\/\/github\.com\/evalmany\/evalmany\/issues\/\d+$/,
      `${section}.${key}`,
    );
  for (const gap of allRows.filter(({ row }) => row.status === 'gap')) checkGap(gap);
  const parity = allRows.find(({ row }) => row.status === 'parity');
  assert.ok(parity);
  const gap = structuredClone(parity);
  gap.row.status = 'gap';
  delete gap.row.plan;
  assert.throws(() => checkGap(gap), assert.AssertionError);
  gap.row.plan = 'https://github.com/evalmany/evalmany/issues/129';
  assert.doesNotThrow(() => checkGap(gap));
});

const isPending = (fact) => /\bpending\b/i.test(fact.value);
const citesPull = (fact) => [fact.source, ...(fact.also ?? [])].some((url) => pullLink.test(url));

/** What the matrix promises about a fact whose wording says that its work is pending. */
function pendingProblems(entries) {
  const problems = [];
  for (const { tool, key, row } of entries) {
    if (!isPending(row.evalmany)) continue;
    const where = `${tool}.${key}`;
    if (row.status !== 'gap') problems.push(`${where}: names a pending recipe and is no gap`);
    if (!citesPull(row.evalmany)) {
      problems.push(`${where}: names a pending recipe and cites no pull request`);
    }
    if (row.evalmany.verified !== false) {
      problems.push(`${where}: names a pending recipe and is verified`);
    }
  }
  return problems;
}

test('a fact that names pending work is a gap, cites its pull request and stays unverified', () => {
  assert.deepEqual(pendingProblems(allRows), []);
  // No row is pending once its recipe merges, so each rule is shown on a changed copy of a row.
  const pullRequest = 'https://github.com/evalmany/evalmany/pull/64';
  const parity = allRows.find(({ row }) => row.status === 'parity');
  assert.ok(parity);
  const gap = structuredClone(parity);
  gap.row.status = 'gap';
  gap.row.evalmany.source = 'https://example.com/source';
  gap.row.evalmany.also = [];
  gap.row.evalmany.verified = true;
  const problems = ({ row }, ...changes) => {
    const copy = structuredClone(row);
    for (const change of changes) change(copy.evalmany);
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

test('each note is on the page that it belongs to', () => {
  assert.ok(data.notes.length > 0);
  for (const note of data.notes) assert.ok(renderedPages.features.includes(note), note);
  const checklistNotes = data.checklistNotes.DeepEval;
  assert.ok(checklistNotes.length > 0);
  for (const note of checklistNotes) {
    assert.ok(renderedPages.checklists.includes(note), note);
    assert.ok(!renderedPages.features.includes(note), note);
  }
});

test('the pages link each other by their public address', () => {
  assert.ok(renderedPages.features.includes(`](${publicUrl}/comparison/deepeval-checklist/)`));
  assert.ok(renderedPages.checklists.includes(`](${publicUrl}/comparison/)`));
});

test('the README block links each page by its public address and counts the statuses', () => {
  const [matrixLine, checklistLine, ...more] = renderComparison(data)
    .split('\n')
    .filter((line) => line.startsWith('- '));
  assert.equal(more.length, 0);
  const matrix = Object.values(data.features.DeepEval);
  const checklist = Object.values(data.checklists.DeepEval);
  const count = (rows, wanted) => rows.filter(({ status }) => status === wanted).length;
  const metrics = (rows) => rows.reduce((sum, { covers = 1 }) => sum + covers, 0);
  const checkGapCount = (line, rows) => {
    const gaps = rows.filter(({ status }) => status === 'gap');
    if (gaps.length === 0) assert.ok(!line.includes('It is behind on'));
    else if (metrics(rows) === rows.length) {
      assert.ok(line.includes(`It is behind on ${gaps.length}, each with a plan.`));
    } else {
      assert.ok(
        line.includes(
          `It is behind on ${gaps.length} rows (${metrics(gaps)} metrics), each with a plan.`,
        ),
      );
    }
  };
  const base = `${publicUrl}/comparison/`;
  assert.ok(matrixLine.includes(`](${base}#deepeval-features)`));
  assert.ok(matrixLine.includes(`${matrix.length} features`));
  assert.ok(
    matrixLine.includes(
      `ahead on ${count(matrix, 'ahead')} and at parity on ${count(matrix, 'parity')}.`,
    ),
  );
  assert.ok(matrixLine.includes(`It leaves ${count(matrix, 'out of scope')} out of scope.`));
  checkGapCount(matrixLine, matrix);
  assert.ok(checklistLine.includes(`](${base}deepeval-checklist/)`));
  assert.ok(metrics(checklist) > checklist.length, 'some row covers several metrics');
  assert.ok(
    checklistLine.includes(`${checklist.length} rows covering ${metrics(checklist)} metrics`),
  );
  assert.ok(
    checklistLine.includes(
      `ahead on ${count(checklist, 'ahead')} and at parity on ${count(checklist, 'parity')} rows.`,
    ),
  );
  checkGapCount(checklistLine, checklist);
  for (const hasGap of [false, true]) {
    const changed = structuredClone(data);
    const rows = Object.values(changed.checklists.DeepEval);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      if (row.status === 'gap') {
        row.status = 'parity';
        delete row.plan;
      }
    }
    if (hasGap) {
      rows[0].status = 'gap';
      rows[0].plan = 'https://github.com/evalmany/evalmany/issues/129';
    }
    const line = renderComparison(changed)
      .split('\n')
      .find((item) => item.includes(`](${base}deepeval-checklist/)`));
    assert.ok(line);
    checkGapCount(line, rows);
  }
  assert.ok(!checklistLine.includes('By group'));
});

test('the README block links only pages that the site makes, and headings that they have', () => {
  const pages = new Map(
    renderComparisonPages(data).map(({ route, markdown }) => [route, anchorsOfText(markdown)]),
  );
  const urls = [...renderComparison(data).matchAll(/\]\((https:\/\/[^)]+)\)/g)]
    .map(([, url]) => url)
    .filter((url) => url.startsWith(`${publicUrl}/`));
  assert.ok(urls.length >= 3);
  for (const url of urls) {
    const [path, hash] = url.slice(`${publicUrl}/`.length).split('#');
    const route = path.replace(/\/$/, '');
    assert.ok(pages.has(route), `${url}: no such page`);
    if (hash !== undefined) assert.ok(pages.get(route).has(hash), `${url}: no such heading`);
  }
});

test('the checklist page names the gaps by group, or by feature when a gap has no group', () => {
  const changed = structuredClone(data);
  const make = (feature, status, group) => {
    const {
      plan: _plan,
      covers: _covers,
      ...row
    } = structuredClone(Object.values(data.checklists.DeepEval)[0]);
    return { ...row, feature, status, group, ...(status === 'gap' ? { plan: 'planned' } : {}) };
  };
  changed.checklists.DeepEval = {
    a: make('Alpha', 'gap', 'First'),
    b: make('Beta', 'gap', 'First'),
    c: make('Gamma', 'gap', 'Second'),
    d: make('Delta', 'parity', 'Second'),
    e: make('Epsilon', 'out of scope', 'Second'),
  };
  assert.ok(
    renderChecklistPage(changed, 'DeepEval').includes(
      '5 metrics with sources. evalmany is ahead on 0 and at parity on 1. It is behind on 3, each with a plan. By group: First (2); Second (1). It leaves 1 out of scope.',
    ),
  );
  assert.ok(renderComparison(changed).includes('It is behind on 3, each with a plan. It leaves 1'));
  delete changed.checklists.DeepEval.b.group;
  assert.ok(
    renderChecklistPage(changed, 'DeepEval').includes(
      'It is behind on 3, each with a plan: Alpha; Beta; Gamma. It leaves 1 out of scope.',
    ),
  );
});

test('a row that covers several metrics is counted as one row and as its metrics', () => {
  const changed = structuredClone(data);
  const make = (feature, status, covers) => {
    const {
      plan: _plan,
      covers: _covers,
      ...row
    } = structuredClone(Object.values(data.checklists.DeepEval)[0]);
    return {
      ...row,
      feature,
      status,
      group: 'Only',
      ...(covers === undefined ? {} : { covers }),
      ...(status === 'gap' ? { plan: 'planned' } : {}),
    };
  };
  changed.checklists.DeepEval = {
    a: make('Alpha', 'gap', 4),
    b: make('Beta', 'gap'),
    c: make('Gamma', 'parity', 2),
    d: make('Delta', 'ahead'),
  };
  const page = renderChecklistPage(changed, 'DeepEval');
  assert.ok(
    page.includes(
      '4 rows covering 8 metrics with sources. evalmany is ahead on 1 and at parity on 1 rows. It is behind on 2 rows (5 metrics), each with a plan. By group: Only (2). It leaves 0 out of scope.',
    ),
  );
  assert.ok(
    renderComparison(changed).includes(
      '4 rows covering 8 metrics with sources. evalmany is ahead on 1 and at parity on 1 rows. It is behind on 2 rows (5 metrics), each with a plan. It leaves 0 out of scope.',
    ),
  );
  for (const row of Object.values(changed.checklists.DeepEval)) delete row.covers;
  assert.ok(renderChecklistPage(changed, 'DeepEval').includes('4 metrics with sources. evalmany'));
});

test('a row that says how many metrics it covers has the same number in `covers`', () => {
  for (const [key, row] of Object.entries(data.checklists.DeepEval)) {
    const said = /^Covers (\d+) DeepEval metrics?\./.exec(row.tool.value)?.[1];
    if (said !== undefined) assert.equal(row.covers ?? 1, Number(said), key);
    if (row.covers !== undefined) {
      assert.ok(Number.isInteger(row.covers) && row.covers > 1, `${key}: covers`);
    }
  }
});

test('other tools get their own matrix, checklist page and README line, linked by the heading anchor', () => {
  const changed = structuredClone(data);
  const anchors = {
    DeepEval: 'deepeval',
    promptfoo: 'promptfoo',
    'Arize Phoenix': 'arize-phoenix',
    'vitest-evals': 'vitest-evals',
    'evalite 1.0': 'evalite-10',
  };
  const row = () => ({ first: structuredClone(Object.values(data.features.DeepEval)[0]) });
  for (const name of Object.keys(anchors).slice(1)) changed.features[name] = row();
  changed.checklists.promptfoo = row();
  const page = renderComparisonPage(changed);
  const block = renderComparison(changed);
  for (const [name, anchor] of Object.entries(anchors)) {
    assert.ok(page.includes(`\n### ${name}: features\n`), name);
    assert.ok(page.includes(`\n### ${name}: evidence\n`), name);
    assert.ok(block.includes(`](${publicUrl}/comparison/#${anchor}-features)`), name);
  }
  const pages = renderComparisonPages(changed);
  assert.deepEqual(
    pages.map(({ route, label }) => [route, label]),
    [
      ['comparison', 'Tool comparison'],
      ['comparison/deepeval-checklist', 'DeepEval metric checklist'],
      ['comparison/promptfoo-checklist', 'promptfoo metric checklist'],
    ],
  );
  assert.ok(pages[2].markdown.startsWith('# promptfoo metric checklist\n'));
  assert.ok(block.includes(`](${publicUrl}/comparison/promptfoo-checklist/)`));
  assert.ok(page.includes(`](${publicUrl}/comparison/promptfoo-checklist/)`));
});

test('the comparison page groups every matrix and its evidence under one "Detailed comparison"', () => {
  const changed = structuredClone(data);
  changed.features.promptfoo = { first: structuredClone(Object.values(data.features.DeepEval)[0]) };
  for (const copy of [data, changed]) {
    const page = renderComparisonPage(copy);
    assert.doesNotMatch(page, /Feature matrix against|Evidence for the matrix against/);
    const headings = headingsOfText(page);
    const h2 = headings.filter(([level]) => level === 2).map(([, text]) => text);
    assert.deepEqual(h2, [
      'Notes',
      'Detailed comparison',
      ...copy.tools.map(({ name }) => name),
      'Updating the evidence',
    ]);
    const from = headings.findIndex(([, text]) => text === 'Detailed comparison');
    const to = headings.findIndex(([level], index) => index > from && level === 2);
    const inside = headings.slice(from + 1, to);
    const matrixHeadings = Object.keys(copy.features).flatMap((name) => [
      `${name}: features`,
      `${name}: evidence`,
    ]);
    assert.deepEqual(
      inside.filter(([level]) => level === 3).map(([, text]) => text),
      matrixHeadings,
    );
    assert.ok(
      inside.every(([level]) => level >= 3),
      'the group headings are below the matrices',
    );
    assert.ok(
      inside.some(([level]) => level === 4),
      'a matrix has group headings',
    );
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

const footprintRow = (summary, name) =>
  summary
    .split('\n')
    .find((line) => line.startsWith(`| ${name} `) || line.startsWith(`| **${name}** `));

test('every install count is measured on one basis and the README says so', () => {
  const summary = renderComparison(data);
  assert.match(summary, /\| deps \/ installed\s+\|/);
  assert.match(footprintRow(summary, 'evalmany'), /\*\*0 \/ 2 · 0 \/ 2\*\*/);
  assert.match(footprintRow(summary, 'LangSmith'), /1 \/ 5\s+\|$/);
  assert.match(footprintRow(summary, 'pydantic-evals'), /7 \/ 23\s+\|$/);
  assert.match(footprintRow(summary, 'Inspect AI'), /40 \/ 80\s+\|$/);
  assert.doesNotMatch(summary, /runner\)/);
  assert.match(summary, /already has its runner \(Vitest for npm, pytest for PyPI\)/);
  assert.match(summary, /brings its own runner was measured in an empty project/);
  assert.match(summary, /evalmany shows npm, then PyPI/);
  assert.match(summary, /evalmany counts exclude the CLI/);

  const unverified = structuredClone(data);
  unverified.tools.find(({ name }) => name === 'LangSmith').facts.installPackages.verified = false;
  unverified.tools.find(({ name }) => name === 'evalmany').facts.pypiInstallPackages.verified =
    false;
  assert.match(footprintRow(renderComparison(unverified), 'LangSmith'), /1 \/ \?\s+\|$/);
  assert.match(footprintRow(renderComparison(unverified), 'evalmany'), /\*\*0 \/ 2 · 0 \/ \?\*\*/);
});

const installFact = (copy, tool, key = 'installPackages') =>
  copy.tools.find(({ name }) => name === tool).facts[key];

test('every install count states its ecosystem and basis', () => {
  assert.deepEqual(installBasisProblems(data), []);
  const installKeys = { npm: 'installPackages', pypi: 'pypiInstallPackages' };
  const pythonOnly = ['pydantic-evals', 'Inspect AI'];
  const published = {
    evalmany: ['npm', 'pypi'],
    'pydantic-evals': ['pypi'],
    'Inspect AI': ['pypi'],
  };
  for (const { name, facts } of data.tools) {
    const ecosystems = Object.keys(installKeys).filter(
      (ecosystem) => installKeys[ecosystem] in facts,
    );
    const expected = published[name] ?? ['npm'];
    assert.deepEqual(ecosystems, expected, name);
    for (const ecosystem of ecosystems) {
      const fact = facts[installKeys[ecosystem]];
      assert.equal(fact.ecosystem, ecosystem, name);
      assert.ok(Object.hasOwn(fact, 'preinstalled'), name);
      assert.ok(!('runnerCounted' in fact), name);
    }
  }
  assert.equal(installFact(data, 'evalmany').preinstalled, 'vitest@5.1.2');
  assert.equal(installFact(data, 'evalmany', 'pypiInstallPackages').preinstalled, 'pytest@9.2.0');
  assert.equal(installFact(data, 'promptfoo').preinstalled, null);
  for (const tool of pythonOnly) {
    assert.equal(installFact(data, tool, 'pypiInstallPackages').preinstalled, null, tool);
  }
});

test('a missing or contradicted install basis, method or fact pair is rejected', () => {
  const pypi = 'pypiInstallPackages';
  const cases = [
    [
      'LangSmith',
      (facts) => delete facts.installPackages.preinstalled,
      /LangSmith .* must be vitest@<version> or null/,
    ],
    [
      'LangSmith',
      (facts) => delete facts.installPackages.ecosystem,
      /LangSmith installPackages: ecosystem must be npm, got undefined/,
    ],
    [
      'LangSmith',
      (facts) => (facts.installPackages.value = 'Not applicable'),
      /LangSmith installPackages: value must be a count/,
    ],
    [
      'LangSmith',
      (facts) => delete facts.installPackages.method,
      /LangSmith installPackages: needs a method/,
    ],
    [
      'pydantic-evals',
      (facts) => delete facts[pypi].preinstalled,
      /pydantic-evals .* must be pytest@<version> or null/,
    ],
    [
      'pydantic-evals',
      (facts) => (facts[pypi].preinstalled = 'vitest@5.1.2'),
      /pydantic-evals .* must be pytest@<version> or null, got vitest@5.1.2/,
    ],
    [
      'evalmany',
      (facts) => (facts[pypi].method = ''),
      /evalmany pypiInstallPackages: needs a method/,
    ],
    [
      'Inspect AI',
      (facts) => (facts[pypi].ecosystem = 'npm'),
      /Inspect AI pypiInstallPackages: ecosystem must be pypi, got npm/,
    ],
    [
      'Inspect AI',
      (facts) => delete facts.pypiDependencies,
      /Inspect AI: needs pypiInstallPackages and pypiDependencies; missing pypiDependencies/,
    ],
    [
      'Inspect AI',
      (facts) => delete facts[pypi],
      /Inspect AI: needs pypiInstallPackages and pypiDependencies; missing pypiInstallPackages/,
    ],
    [
      'Inspect AI',
      (facts) => {
        delete facts[pypi];
        delete facts.pypiDependencies;
      },
      /Inspect AI: needs installPackages and dependencies, or the pypi pair/,
    ],
    [
      'DeepEval',
      (facts) => (facts.pypiDependencies = structuredClone(facts.dependencies)),
      /DeepEval: needs pypiInstallPackages and pypiDependencies; missing pypiInstallPackages/,
    ],
    [
      'evalmany',
      (facts) => delete facts.installPackages,
      /evalmany: needs installPackages and dependencies; missing installPackages$/m,
    ],
    [
      'evalmany',
      (facts) => delete facts.pypiDependencies,
      /evalmany: needs pypiInstallPackages and pypiDependencies; missing pypiDependencies/,
    ],
    [
      'evalmany',
      (facts) => {
        delete facts[pypi];
        delete facts.pypiDependencies;
      },
      /evalmany: needs pypiInstallPackages and pypiDependencies; missing pypiInstallPackages and pypiDependencies/,
    ],
    [
      'evalmany',
      (facts) => {
        delete facts.installPackages;
        delete facts.dependencies;
      },
      /evalmany: needs installPackages and dependencies; missing installPackages and dependencies/,
    ],
  ];
  for (const [tool, change, expected] of cases) {
    const copy = structuredClone(data);
    change(copy.tools.find(({ name }) => name === tool).facts);
    assert.match(installBasisProblems(copy).join('\n'), expected, tool);
    assert.throws(() => updateComparison(`${start}\n\n${end}\n`, copy), expected, tool);
  }
});

test('the page prints the basis of an install count from its fields, not from its method text', () => {
  const page = renderComparisonPage(data);
  const installFacts = data.tools.flatMap(({ facts }) =>
    Object.values(facts).filter(({ ecosystem }) => ecosystem !== undefined),
  );
  assert.equal(page.split('Basis: ').length - 1, installFacts.length);
  assert.ok(page.includes('Basis: empty project. npm install --dry-run'));
  assert.ok(page.includes('Basis: empty venv. uv venv --python 3.12'));
  assert.ok(page.includes('Basis: vitest 5.1.2 installed first. Fresh temp project'));
  assert.ok(page.includes('Basis: pytest 9.2.0 installed first. uv venv --python 3.12'));

  const changed = structuredClone(data);
  const fact = installFact(changed, 'LangSmith');
  fact.preinstalled = 'vitest@4.1.12';
  fact.method = 'the project was empty';
  assert.deepEqual(installBasisProblems(changed), []);
  assert.ok(
    renderComparisonPage(changed).includes(
      'Basis: vitest 4.1.12 installed first. the project was empty',
    ),
  );
});

test('the snapshot date is the newest retrieval date of the evidence', () => {
  const dates = [...JSON.stringify(data).matchAll(/"retrieved":"(\d{4}-\d{2}-\d{2})"/g)]
    .map((match) => match[1])
    .sort();
  assert.equal(data.snapshot, dates.at(-1));
});

test('a deprecated tool is marked in its footprint row with its date and a link to its source', () => {
  const { facts } = data.tools.find(({ name }) => name === 'evalite');
  assert.equal(facts.deprecation.verified, true);
  assert.match(facts.deprecation.short, /^archived \d{4}-\d{2}-\d{2}$/);
  assert.ok(
    footprintRow(renderComparison(data), 'evalite').startsWith(
      `| evalite ([${facts.deprecation.short}](${facts.deprecation.source}))`,
    ),
  );

  const unverified = structuredClone(data);
  unverified.tools.find(({ name }) => name === 'evalite').facts.deprecation.verified = false;
  assert.ok(footprintRow(renderComparison(unverified), 'evalite').startsWith('| evalite '));
  assert.doesNotMatch(footprintRow(renderComparison(unverified), 'evalite'), /archived/);
});

/** An evalmany fact cites a file of this repository as its source. A pull request is extra evidence. */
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

test('an evalmany fact cites a file of this repository, and a pull request is extra evidence only', () => {
  const found = allRows.flatMap(({ tool, key, row }) =>
    linkProblems(`${tool}.${key}`, row.evalmany),
  );
  assert.deepEqual(found, []);
  const file = 'https://github.com/evalmany/evalmany/blob/main/docs/guide.md';
  const pull = 'https://github.com/evalmany/evalmany/pull/64';
  assert.deepEqual(linkProblems('fact', { source: file, also: [pull] }), []);
  assert.equal(linkProblems('fact', { source: pull, also: [file] }).length, 1);
  assert.equal(linkProblems('fact', { source: pull }).length, 1);
  const wrong = { source: file, also: [`${pull}/files`, 'https://example.com'] };
  assert.equal(linkProblems('fact', wrong).length, 2);
});

test('the repository links of the evalmany evidence name existing files and headings', () => {
  const evalmany = data.tools.find(({ name }) => name === 'evalmany');
  const urls = [
    ...Object.values(evalmany.facts).map(({ source }) => source),
    ...allRows.flatMap(({ row }) => [row.evalmany.source, ...(row.evalmany.also ?? [])]),
    ...allRows.flatMap(({ row }) => (row.plan === undefined ? [] : [row.plan])),
  ];
  for (const url of urls) {
    const link = repoLink.exec(url);
    if (link === null) continue;
    const [, path, hash] = link;
    assert.ok(existsSync(new URL(path, repoRoot)), `${url}: no such file`);
    if (hash !== undefined) assert.ok(headingAnchors(path).has(hash), `${url}: no such heading`);
  }
});
