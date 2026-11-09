// Generates README's comparison block and docs/comparison.md from docs/comparison.json.
// No network calls: retrieve and review evidence separately, then run pnpm docs:comparison.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');
const dataFile = join(root, 'docs/comparison.json');
const read = (file) => readFileSync(file, 'utf8');
const loadData = () => JSON.parse(read(dataFile));
const cell = (value) => String(value).replaceAll('|', '\\|').replaceAll('<', '&lt;');
const show = (fact) => `${cell(fact.value)}${fact.verified ? '' : ' (unverified)'}`;
const brief = (fact) => (fact.verified ? cell(fact.short ?? fact.value) : '?');
const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');

// Match reports.mjs: generated Markdown must already have the repository's formatting.
function format(text, file) {
  const biome = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome');
  return execFileSync(process.execPath, [biome, 'format', `--stdin-file-path=${file}`], {
    cwd: root,
    input: text,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
}

function dates(data, keys) {
  const values = [
    ...new Set(data.tools.flatMap(({ facts }) => keys.map((key) => facts[key].retrieved))),
  ].sort();
  return values.length === 1 ? values[0] : `${values[0]} to ${values.at(-1)}`;
}

/** How a feature row compares trialkit with another tool. */
export const featureStatuses = ['ahead', 'parity', 'gap', 'out of scope'];

// The anchor that GitHub and the site give to a heading.
const anchor = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replaceAll(' ', '-');
const matrixTitle = (name) => `Feature matrix against ${name}`;
// A feature fact cites one source. `also` adds more sources for the same claim.
const sourceLinks = (fact) =>
  [fact.source, ...(fact.also ?? [])]
    .map((url, index) => `[${index === 0 ? 'source' : index + 1}](${url})`)
    .join(' ');
const factCell = (fact) => `${show(fact)} ${sourceLinks(fact)}`;
const planLink = (plan) => (plan.startsWith('https://') ? `[planned](${plan})` : plan);
const statusCell = ({ status, plan }) =>
  plan === undefined ? status : `${status} (${planLink(plan)})`;
const evidenceRow = (feature, side, fact) => [
  cell(feature),
  cell(side),
  sourceLinks(fact),
  fact.retrieved,
  cell(fact.method),
];

/** The rows in order, split where `group` changes. A row without a `group` gets no sub-heading. */
function groupRows(rows) {
  const sections = [];
  for (const row of rows) {
    const last = sections.at(-1);
    if (last !== undefined && last.group === row.group) last.rows.push(row);
    else sections.push({ group: row.group, rows: [row] });
  }
  return sections;
}

const matrixTable = (name, rows) =>
  table(
    ['Feature', cell(name), 'trialkit', 'Status'],
    rows.map((row) => [
      cell(row.feature),
      factCell(row.tool),
      factCell(row.trialkit),
      statusCell(row),
    ]),
  );

/** The gaps for the README: each feature, or the count in each group when every gap has a group. */
function behindSentence(gaps) {
  if (gaps.length === 0) return [];
  const lead = `It is behind on ${gaps.length}, each with a plan`;
  if (gaps.some(({ group }) => group === undefined)) {
    return [`${lead}: ${gaps.map(({ feature }) => feature).join('; ')}.`];
  }
  const counts = [...Map.groupBy(gaps, ({ group }) => group)].map(
    ([group, list]) => `${group} (${list.length})`,
  );
  return [`${lead}. By group: ${counts.join('; ')}.`];
}

/** One README line for a matrix: the count of each status, the gaps and the link to its section. */
function matrixLine(name, rows) {
  const count = (wanted) => rows.filter(({ status }) => status === wanted).length;
  return [
    `${matrixTitle(name)}, ${rows.length} features with sources.`,
    `trialkit is ahead on ${count('ahead')} and at parity on ${count('parity')}.`,
    ...behindSentence(rows.filter(({ status }) => status === 'gap')),
    `It leaves ${count('out of scope')} out of scope.`,
    `[Rows, sources and plans](docs/comparison.md#${anchor(matrixTitle(name))}).`,
  ].join(' ');
}

/** The matrix of each tool in `features`, then the evidence of each row. */
function featureSections(features) {
  return Object.entries(features).flatMap(([name, entries]) => {
    const rows = Object.values(entries);
    return [
      `## ${matrixTitle(name)}`,
      '',
      `Status shows how trialkit compares with ${name}:`,
      '',
      `- **ahead**: trialkit does it in its open-source packages. The cited ${name} sources show nothing equal, or show it only with an account.`,
      '- **parity**: both do it at a similar level.',
      `- **gap**: ${name} does it and trialkit does not yet. The status links the plan, or says planned.`,
      `- **out of scope**: ${name} does it. trialkit leaves it to other tools by design ([non-goals](design.md#3-goals-and-non-goals)).`,
      '',
      '(unverified) marks a claim that the cited source did not establish, such as a feature that was not found. It does not prove that the feature is absent. It also marks a trialkit claim about work that is not merged: only the pull request states it, so the claim stays unverified until the pull request merges.',
      '',
      ...groupRows(rows).flatMap(({ group, rows: part }) => [
        ...(group === undefined ? [] : [`### ${group}`, '']),
        matrixTable(name, part),
        '',
      ]),
      `### Evidence for the matrix against ${name}`,
      '',
      table(
        ['Feature', 'Side', 'Source', 'Retrieved', 'Measurement'],
        rows.flatMap((row) => [
          evidenceRow(row.feature, name, row.tool),
          evidenceRow(row.feature, 'trialkit', row.trialkit),
        ]),
      ),
      '',
    ];
  });
}

/** The compact README table and its source links. The full page keeps versions and measurement notes. */
export function renderComparison(data) {
  const tools = [
    ...data.tools.filter(({ name }) => name === 'trialkit'),
    ...data.tools.filter(({ name }) => name !== 'trialkit'),
  ];
  const rows = tools.map(({ name, facts }) => {
    const row = [
      cell(name),
      `${brief(facts.runner)} (${brief(facts.languages)})`,
      brief(facts.repeat),
      brief(facts.outcome),
      `${brief(facts.history)}; ${brief(facts.hosted)}`,
      `${brief(facts.dependencies)} / ${brief(facts.installPackages)}`,
    ];
    return name === 'trialkit' ? row.map((value) => `**${value}**`) : row;
  });
  const sources = tools.map(({ name, facts }) => {
    const urls = [...new Set(Object.values(facts).map((fact) => fact.source))];
    return `- **${cell(name)}:** ${urls.map((url, index) => `[source ${index + 1}](${url})`).join(', ')}.`;
  });
  const keys = ['runner', 'languages', 'repeat', 'outcome', 'history', 'hosted', 'installPackages'];
  return format(
    [
      `Documented features and npm footprint, retrieved ${dates(data, keys)}. **?** means not established by the source, not absent. npm counts are direct dependencies / packages that a fresh \`npm install\` adds, including resolved peers; — is a Python distribution. [Versions, methods and evidence](docs/comparison.md).`,
      '',
      table(
        ['Tool', 'Runs in', 'Repeats', 'Error / fail', 'Results / service', 'npm deps / installed'],
        rows,
      ),
      '',
      ...Object.entries(data.features).flatMap(([name, entries]) => [
        matrixLine(name, Object.values(entries)),
        '',
      ]),
      '<details>',
      '<summary>Sources</summary>',
      '',
      ...sources,
      '',
      '</details>',
      '',
    ].join('\n'),
    'README.md',
  );
}

/** Every stored fact, including additional release notes, with its own evidence. */
export function renderComparisonPage(data) {
  const sections = data.tools.flatMap(({ name, facts }) => [
    `## ${name}`,
    '',
    table(
      ['Fact', 'Value', 'Source', 'Retrieved', 'Measurement'],
      Object.entries(facts).map(([key, fact]) => [
        cell(key),
        show(fact),
        `[source](${fact.source})`,
        fact.retrieved,
        cell(fact.method),
      ]),
    ),
    '',
  ]);
  return format(
    [
      '# Tool comparison',
      '',
      `Snapshot: ${data.snapshot}. Generated from [comparison.json](comparison.json) by \`pnpm docs:comparison\`. Do not edit this page or the README comparison block by hand.`,
      '',
      ...data.notes.flatMap((note) => [note, '']),
      ...featureSections(data.features),
      '## Updating the evidence',
      '',
      'The generator and `pnpm check:docs` use local JSON only. They do not refresh facts or make network requests. A person must retrieve the package metadata and feature documentation, record each source URL, retrieval date and measurement method, and set `verified` to false for anything not established. Then run `pnpm docs:comparison`.',
      '',
      'An optional `short` label keeps a README cell concise; `value` keeps the full claim and its evidence here. The README shows `?` for an unverified fact and puts trialkit first in bold.',
      '',
      'For npm metadata, read `https://registry.npmjs.org/<package>/latest` (encode a scoped slash as `%2f`), then record the version-specific URL. Keep prerelease and website release claims separate from `latest`. Count only `dependencies` keys and read the exact `peerDependencies.vitest` field; a Vitest dependency is not a peer.',
      '',
      'For install counts, create a new directory under the OS temporary directory and run `npm install --dry-run --ignore-scripts --json --prefix <temp-dir> <package>@<version>`. npm prints one `add` line for each package before the JSON object; read `added` from the object. Record the added count, npm/Node versions, platform and flags in the fact. Do not run the measurement in this repository. Remove the temporary directory afterwards. This is a snapshot, not a lockfile or a claim about the smallest possible install.',
      '',
      'Unverified values remain visible. A missing repeat/error fact is not proof that a tool lacks it. Hosted history and local execution are separate facts. These are documentation checks, not live model or service tests.',
      '',
      'Each section of `features` compares trialkit with one tool from `tools`. A row has a `feature` label, a `tool` fact, a `trialkit` fact and a `status`: `ahead`, `parity`, `gap` or `out of scope`. Both facts have the fields of any fact, and an optional `also` list adds source URLs for the same claim. Link a trialkit fact to the file of this repository that states it; its `source` is always such a file. For work that is not merged, also link its pull request in `also`, as extra evidence only, and set `verified` to false until it merges. Set `verified` to false for a feature that you did not find. A `gap` also needs a `plan`: the word `planned`, or an https link to its issue or design section. An optional `group` names the sub-heading above the row. Keep the rows of one group next to each other, because each change of `group` starts a new table. When every gap has a group, the README lists the gaps by group, not by name. To compare another tool, add a section with its name.',
      '',
      ...sections,
    ].join('\n'),
    'docs/comparison.md',
  );
}

/** Replaces exactly one marked block and preserves all text outside it. */
export function updateComparison(text, data) {
  const starts = [...text.matchAll(/^<!-- comparison:start -->\r?$/gm)];
  const ends = [...text.matchAll(/^<!-- comparison:end -->\r?$/gm)];
  if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) {
    throw new Error(
      'README.md: comparison markers must contain exactly one start followed by one end',
    );
  }
  const from = starts[0].index + starts[0][0].length;
  const to = ends[0].index;
  return `${text.slice(0, from)}\n\n${renderComparison(data)}\n${text.slice(to)}`;
}

/** The read-only current-block check used by check-docs.mjs. */
export function comparisonProblems({
  data = loadData(),
  readme = join(root, 'README.md'),
  page = join(root, 'docs/comparison.md'),
} = {}) {
  const problems = [];
  try {
    const source = read(readme);
    if (updateComparison(source, data) !== source)
      problems.push(`${readme}: comparison block is out of date: run pnpm docs:comparison`);
  } catch (error) {
    problems.push(`${readme}: ${error.message}`);
  }
  if (!existsSync(page) || read(page) !== renderComparisonPage(data)) {
    problems.push(`${page}: comparison page is out of date: run pnpm docs:comparison`);
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const data = loadData();
  if (process.argv.includes('--check')) {
    const problems = comparisonProblems({ data });
    for (const problem of problems) console.log(problem);
    process.exitCode = problems.length > 0 ? 1 : 0;
  } else if (process.argv.length > 2) {
    throw new Error(
      'Use node scripts/comparison.mjs [--check]. Evidence refresh is manual; see docs/comparison.md.',
    );
  } else {
    const readme = join(root, 'README.md');
    const page = join(root, 'docs/comparison.md');
    for (const [file, text] of [
      [readme, updateComparison(read(readme), data)],
      [page, renderComparisonPage(data)],
    ]) {
      if (!existsSync(file) || read(file) !== text) writeFileSync(file, text);
    }
  }
}
