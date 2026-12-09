import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { BASE, SITE_URL } from '../../site/scripts/repo.mjs';
import {
  comparisonProblems,
  featureStatuses,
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
const repoLink = /^https:\/\/github\.com\/lzehrung\/trialkit\/blob\/main\/([^#]+)(?:#(.+))?$/;
const pullLink = /^https:\/\/github\.com\/lzehrung\/trialkit\/pull\/\d+$/;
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

test('detects a stale README block without rewriting it', () => {
  const dir = scratch('trialkit-comparison-test-');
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
});

test('every tool and fact has dated evidence, and the comparison page shows it', () => {
  const page = renderedPages.features;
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
function anchorsOfText(text) {
  const anchors = new Set();
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^#{1,6} +(.+?) *$/.exec(line);
    if (heading) anchors.add(anchorOf(heading[1]));
  }
  return anchors;
}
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

test('distinguishes system_one parity from the two-metric hybrid pilot', () => {
  const { jevModes, jevHybrid } = data.checklists.DeepEval;
  assert.equal(jevModes.status, 'parity');
  assert.match(jevModes.feature, /system_one/);
  assert.doesNotMatch(jevModes.feature, /hybrid/i);
  assert.equal(jevHybrid.status, 'parity');
  assert.match(jevHybrid.feature, /for Faithfulness and Answer Relevancy$/);
  assert.match(jevHybrid.trialkit.value, /hybrid faithfulness and answer relevance only/);
  assert.match(
    jevHybrid.trialkit.value,
    /an optional fallback model answers every question in one request/,
  );
  assert.match(jevHybrid.trialkit.value, /yes above 0\.65, no below 0\.35, idk between/);
  assert.match(jevHybrid.trialkit.value, /no truths_extraction_limit/);
  assert.match(
    jevHybrid.trialkit.value,
    /Claims at DeepEval.s defaults were lenient on our data, so sentences are the default and claims must be asked for/,
  );
  assert.doesNotMatch(jevHybrid.trialkit.value, /claims design is in calibration|at its defaults/);
  assert.match(
    jevHybrid.trialkit.value,
    /Hybrid faithfulness over sentences was calibrated in Wave 3 and is not recommended over the model alone for faithfulness/,
  );
  assert.match(
    jevHybrid.trialkit.value,
    /on RAGTruth \(indicative, not a clean holdout\) the model alone agrees more/,
  );
  assert.match(
    jevHybrid.trialkit.value,
    /on FRANK \(the clean measurement\) DeepSeek text decisions are worse than the model alone while Haiku text decisions and TypeSafe at 0\.35 are within its intervals/,
  );
  assert.doesNotMatch(jevHybrid.trialkit.value, /does not beat/);
  assert.match(jevHybrid.trialkit.value, /earlier extractor design that sentence items replaced/);
  assert.doesNotMatch(jevHybrid.trialkit.value, /awaits recalibration/);
  assert.match(
    jevHybrid.trialkit.value,
    /answer relevance with a text-model decision step did not complete its first holdout/,
  );
  assert.match(jevHybrid.trialkit.value, /Unassessed cases are left out of the agreement/);
  assert.doesNotMatch(
    jevHybrid.trialkit.value,
    /extractor v[12]|faithfulness-hybrid@2|has not been run/,
  );
});

test('pins the claims numbers of the comparison row to wave3.json', () => {
  const results = new URL('../../examples/metric-recipes/results/', import.meta.url);
  const wave3 = JSON.parse(readFileSync(new URL('wave3.json', results), 'utf8'));
  const { value } = data.checklists.DeepEval.jevHybrid.trialkit;
  const percent = (number) => Math.round(number * 100);
  const claims = (model) =>
    wave3.entries.find((item) => item.id === `frank/faithfulness/${model}+hybrid-claims`);
  const [deepseek, haiku, typesafe] = ['deepseek', 'haiku', 'typesafe'].map(claims);
  assert.ok(
    value.includes(
      `on the FRANK holdout (${deepseek.n} cases) claims agreed with the labels on ${percent(deepseek.agreement)}%, ${percent(haiku.agreement)}% and ${percent(typesafe.agreement)}% of the cases`,
    ),
  );
  // The RAGTruth holdouts are incomplete, with 1 to 6 extraction errors out of 300 cases.
  const stopped = ['deepseek', 'haiku', 'typesafe'].map((model) =>
    wave3.entries.find((item) => item.id === `ragtruth/faithfulness/${model}+hybrid-claims`),
  );
  assert.deepEqual(
    stopped.map(({ status, errors, holdoutCases }) => [status, errors.count, holdoutCases]),
    [
      ['incomplete', 2, 300],
      ['incomplete', 6, 300],
      ['incomplete', 1, 300],
    ],
  );
  assert.ok(value.includes('1 to 6 of 300 cases stopped on an extraction reply'));
  assert.equal(typesafe.fallbackCases, 0);
  assert.match(value, /no case used the fallback/);
  assert.doesNotMatch(value, /recommend[^.]*claims|claims[^.]*recommend/);
});

test('pins the hybrid answer relevance numbers of the comparison row to wave3.json', () => {
  const results = new URL('../../examples/metric-recipes/results/', import.meta.url);
  const wave3 = JSON.parse(readFileSync(new URL('wave3.json', results), 'utf8'));
  const { value } = data.checklists.DeepEval.jevHybrid.trialkit;
  const percent = (number) => Math.round(number * 100);
  const entry = (id) => wave3.entries.find((item) => item.id === id);
  const clause = (id) => {
    const { n, holdoutCases, unassessed, agreement, agreementInterval } = entry(id);
    const { low, high } = agreementInterval;
    return `${n} of ${holdoutCases} cases assessed (${unassessed.count} unassessed, ${percent(unassessed.count / unassessed.selected)}%), agreement on the assessed cases ${percent(agreement)}% (${percent(low)} to ${percent(high)})`;
  };
  for (const id of [
    'wikieval/answer-relevance/deepseek+hybrid-v2',
    'wikieval/answer-relevance/deepseek+hybrid-v2-typesafe',
  ]) {
    assert.ok(value.includes(clause(id)), `${id}: ${clause(id)}`);
  }
});

test('pins the sentence hybrid faithfulness numbers of the comparison row to wave3.json and wave1.json', () => {
  const results = new URL('../../examples/metric-recipes/results/', import.meta.url);
  const read = (name) => JSON.parse(readFileSync(new URL(name, results), 'utf8'));
  const [wave1, wave3] = [read('wave1.json'), read('wave3.json')];
  const { value } = data.checklists.DeepEval.jevHybrid.trialkit;
  const percent = (number) => Math.round(number * 100);
  const hybrid = (set, model) => {
    const entry = wave3.entries.find(
      (item) => item.id === `${set}/faithfulness/${model}+hybrid-sent`,
    );
    const { low, high } = entry.agreementInterval;
    return `${percent(entry.agreement)}% (${percent(low)} to ${percent(high)})`;
  };
  const alone = (set, model) =>
    `${percent(wave1.entries.find((item) => item.id === `${set}/faithfulness/${model}`).agreement)}%`;
  for (const text of [
    `RAGTruth with DeepSeek text decisions ${hybrid('ragtruth', 'deepseek')} [DeepSeek alone ${alone('ragtruth', 'deepseek')}]`,
    `with TypeSafe decisions at the threshold 0.35 ${hybrid('ragtruth', 'typesafe')} [DeepSeek alone ${alone('ragtruth', 'deepseek')}]`,
    `FRANK with DeepSeek text decisions ${hybrid('frank', 'deepseek')} [DeepSeek alone ${alone('frank', 'deepseek')}]`,
    `with Haiku text decisions ${hybrid('frank', 'haiku')} [Haiku alone ${alone('frank', 'haiku')}]`,
    `with TypeSafe decisions at 0.35 ${hybrid('frank', 'typesafe')} [DeepSeek alone ${alone('frank', 'deepseek')}]`,
  ]) {
    assert.ok(value.includes(text), text);
  }
  assert.match(value, /The Haiku run on RAGTruth is incomplete/);
  assert.match(
    value,
    /too strict for TypeSafe \(it passed 11 of 30 faithful RAGTruth development answers\)/,
  );
  assert.match(value, /0\.35 is the development pick, not a default/);
  assert.match(
    value,
    /The RAGTruth holdout is indicative, because that set shaped the design; FRANK is the clean measurement/,
  );
});

test('scopes responsiveness and reliability parity to the local exchange definitions', () => {
  const { agentResponsiveness, voiceReliability } = data.checklists.DeepEval;
  for (const row of [agentResponsiveness, voiceReliability]) {
    assert.equal(row.status, 'parity');
    assert.match(row.trialkit.value, /uncalibrated/i);
    assert.match(row.trialkit.value, /eligible exchanges/);
  }
  assert.match(agentResponsiveness.trialkit.value, /missing.*silent.*unexpected.*exact-repeat/);
  assert.match(agentResponsiveness.trialkit.value, /no decision client/);
  assert.match(voiceReliability.trialkit.value, /not a mean/);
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
        from: `\n## Feature matrix against ${tool}\n`,
        to: `\n### Evidence for the matrix against ${tool}\n`,
        mark: '### ',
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
  changed.checklists.DeepEval.faithfulness.plan = 'https://github.com/lzehrung/trialkit/issues/1';
  changed.features.DeepEval.localTrace.plan = 'planned';
  const label = (row) => {
    if (row.plan === undefined) return row.status;
    return `${row.status} (${row.plan.startsWith('https://') ? `[planned](${row.plan})` : row.plan})`;
  };
  for (const { section, render, tables } of matrices) {
    const found = tables(render(changed));
    // The status comes second, so that a reader sees the verdict before the long claims.
    for (const { head } of found) {
      assert.deepEqual(head, ['Feature', 'Status', 'DeepEval', 'trialkit'], section);
    }
    const body = found.flatMap((matrix) => matrix.rows);
    const expected = Object.values(changed[section].DeepEval);
    assert.equal(body.length, expected.length, section);
    for (const [index, row] of expected.entries()) {
      const [feature, status, tool, trialkit] = body[index];
      assert.equal(feature, row.feature);
      assert.equal(status, label(row));
      assert.ok(tool.includes(row.tool.value) && tool.includes(`[source](${row.tool.source})`));
      assert.ok(trialkit.includes(row.trialkit.value));
      assert.equal(tool.includes('(unverified)'), !row.tool.verified, row.feature);
      assert.equal(trialkit.includes('(unverified)'), !row.trialkit.verified, row.feature);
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
      /^https:\/\/github\.com\/lzehrung\/trialkit\/issues\/\d+$/,
      `${section}.${key}`,
    );
  for (const gap of allRows.filter(({ row }) => row.status === 'gap')) checkGap(gap);
  const parity = allRows.find(({ row }) => row.status === 'parity');
  assert.ok(parity);
  const gap = structuredClone(parity);
  gap.row.status = 'gap';
  delete gap.row.plan;
  assert.throws(() => checkGap(gap), assert.AssertionError);
  gap.row.plan = 'https://github.com/lzehrung/trialkit/issues/129';
  assert.doesNotThrow(() => checkGap(gap));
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
  assert.deepEqual(pendingProblems(allRows), []);
  // No row is pending once its recipe merges, so each rule is shown on a changed copy of a row.
  const pullRequest = 'https://github.com/lzehrung/trialkit/pull/64';
  const parity = allRows.find(({ row }) => row.status === 'parity');
  assert.ok(parity);
  const gap = structuredClone(parity);
  gap.row.status = 'gap';
  gap.row.trialkit.source = 'https://example.com/source';
  gap.row.trialkit.also = [];
  gap.row.trialkit.verified = true;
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
  const checkGapCount = (line, rows) => {
    const gaps = count(rows, 'gap');
    if (gaps === 0) assert.ok(!line.includes('It is behind on'));
    else assert.ok(line.includes(`It is behind on ${gaps}, each with a plan.`));
  };
  const base = `${publicUrl}/comparison/`;
  assert.ok(matrixLine.includes(`](${base}#feature-matrix-against-deepeval)`));
  assert.ok(matrixLine.includes(`${matrix.length} features`));
  assert.ok(
    matrixLine.includes(
      `ahead on ${count(matrix, 'ahead')} and at parity on ${count(matrix, 'parity')}.`,
    ),
  );
  assert.ok(matrixLine.includes(`It leaves ${count(matrix, 'out of scope')} out of scope.`));
  checkGapCount(matrixLine, matrix);
  assert.ok(checklistLine.includes(`](${base}deepeval-checklist/)`));
  assert.ok(checklistLine.includes(`${checklist.length} metrics`));
  assert.ok(
    checklistLine.includes(
      `ahead on ${count(checklist, 'ahead')} and at parity on ${count(checklist, 'parity')}.`,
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
      rows[0].plan = 'https://github.com/lzehrung/trialkit/issues/129';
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
    const { plan: _plan, ...row } = structuredClone(Object.values(data.checklists.DeepEval)[0]);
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
      '5 metrics with sources. trialkit is ahead on 0 and at parity on 1. It is behind on 3, each with a plan. By group: First (2); Second (1). It leaves 1 out of scope.',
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
    assert.ok(page.includes(`\n## Feature matrix against ${name}\n`), name);
    assert.ok(block.includes(`](${publicUrl}/comparison/#feature-matrix-against-${anchor})`), name);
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

test('a footprint says whether its install count includes the runner', () => {
  const summary = renderComparison(data);
  assert.match(footprintRow(summary, 'trialkit'), /\*\*0 \/ 37 \(incl\. runner\)\*\*/);
  assert.match(footprintRow(summary, 'LangSmith'), /1 \/ 5 \(excl\. runner\)/);
  assert.doesNotMatch(footprintRow(summary, 'promptfoo'), /runner\)/);
  assert.match(footprintRow(summary, 'evalite'), /14 \/ 129 \(excl\. runner\)/);
  assert.match(summary, /"incl\. runner" means the count includes the Vitest/);

  const unverified = structuredClone(data);
  unverified.tools.find(({ name }) => name === 'LangSmith').facts.installPackages.verified = false;
  assert.doesNotMatch(footprintRow(renderComparison(unverified), 'LangSmith'), /runner\)/);
  assert.match(renderComparisonPage(data), /\| installPackages \| 5 \(excl\. runner\) \|/);
});

test('the runner flag of an install count follows the Vitest peer of its tool', () => {
  for (const { name, facts } of data.tools) {
    const peer = facts.vitestPeer.value;
    const { runnerCounted } = facts.installPackages;
    if (name === 'evalite') continue; // Vitest is a separate install, but not a declared peer
    if (/^(Not declared|Not applicable)/.test(peer)) continue;
    assert.equal(runnerCounted, !peer.includes('(optional)'), `${name}: ${peer}`);
  }
  assert.equal(
    data.tools.find(({ name }) => name === 'trialkit').facts.installPackages.runnerCounted,
    true,
  );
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
  const found = allRows.flatMap(({ tool, key, row }) =>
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
    ...allRows.flatMap(({ row }) => [row.trialkit.source, ...(row.trialkit.also ?? [])]),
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
