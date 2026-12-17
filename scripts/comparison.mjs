// Renders docs/comparison.json. `pnpm docs:comparison` writes the comparison block of README.md, and
// `--check` verifies it. The comparison pages are not files: the site makes their Markdown with
// `renderComparisonPages` each time it builds (site/scripts/generate.mjs), so no page is committed.
// No network calls: retrieve and review evidence separately, then run pnpm docs:comparison.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SITE_URL, siteUrl } from '../site/scripts/repo.mjs';
import { formatWithBiome } from './format-with-biome.mjs';

const root = join(import.meta.dirname, '..');
const dataFile = join(root, 'docs/comparison.json');
const read = (file) => readFileSync(file, 'utf8');
const loadData = () => JSON.parse(read(dataFile));
const cell = (value) => String(value).replaceAll('|', '\\|').replaceAll('<', '&lt;');
const show = (fact) => `${cell(fact.value)}${fact.verified ? '' : ' (unverified)'}`;
const brief = (fact) => (fact.verified ? cell(fact.short ?? fact.value) : '?');
// A deprecated tool is marked with its label (`short`, with the date) and links the source.
const toolName = ({ name, facts: { deprecation } }) =>
  deprecation?.verified
    ? `${cell(name)} ([${cell(deprecation.short)}](${deprecation.source}))`
    : cell(name);
const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');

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
const checklistTitle = (name) => `${name} metric checklist`;

// The routes of the pages on the site. The README links them by their public address, which
// site/scripts/links.mjs turns into a link of the site and checks.
const comparisonRoute = 'comparison';
const checklistRoute = (name) => `comparison/${anchor(name)}-checklist`;
const pageUrl = (route, hash) => `${SITE_URL}${siteUrl(route, hash)}`;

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

/** The status comes second, so a reader sees the verdict before the long claims. */
const matrixTable = (name, rows) =>
  table(
    ['Feature', 'Status', cell(name), 'trialkit'],
    rows.map((row) => [
      cell(row.feature),
      statusCell(row),
      factCell(row.tool),
      factCell(row.trialkit),
    ]),
  );

/** One table for each run of rows with the same `group`, under a heading `depth` marks deep. */
const groupTables = (name, rows, depth) =>
  groupRows(rows).flatMap(({ group, rows: part }) => [
    ...(group === undefined ? [] : [`${'#'.repeat(depth)} ${group}`, '']),
    matrixTable(name, part),
    '',
  ]);

const evidenceTable = (name, rows) =>
  table(
    ['Feature', 'Side', 'Source', 'Retrieved', 'Measurement'],
    rows.flatMap((row) => [
      evidenceRow(row.feature, name, row.tool),
      evidenceRow(row.feature, 'trialkit', row.trialkit),
    ]),
  );

const count = (rows, wanted) => rows.filter(({ status }) => status === wanted).length;

/** How many metrics of the other tool a row covers: `covers`, or 1 for a row of one metric. */
const metricsOf = (rows) => rows.reduce((sum, { covers = 1 }) => sum + covers, 0);
const bundled = (rows) => metricsOf(rows) !== rows.length;

/** "84 rows covering 135 metrics" when a row can cover several metrics, else "84 metrics". */
const sizeOf = (rows, noun) =>
  bundled(rows)
    ? `${rows.length} rows covering ${metricsOf(rows)} ${noun}`
    : `${rows.length} ${noun}`;

/** The gaps: the count in each group when every gap has a group, or each feature. */
function behindSentence(gaps, { detailed, rows }) {
  if (gaps.length === 0) return [];
  const size = bundled(rows) ? `${gaps.length} rows (${metricsOf(gaps)} metrics)` : gaps.length;
  const lead = `It is behind on ${size}, each with a plan`;
  if (!detailed) return [`${lead}.`];
  if (gaps.some(({ group }) => group === undefined)) {
    return [`${lead}: ${gaps.map(({ feature }) => feature).join('; ')}.`];
  }
  const counts = [...Map.groupBy(gaps, ({ group }) => group)].map(
    ([group, list]) => `${group} (${list.length})`,
  );
  return [`${lead}. By group: ${counts.join('; ')}.`];
}

/** The count of each status of a matrix. `detailed` also says where the gaps are. */
const statusSentences = (rows, { detailed = false } = {}) => [
  `trialkit is ahead on ${count(rows, 'ahead')} and at parity on ${count(rows, 'parity')}${bundled(rows) ? ' rows' : ''}.`,
  ...behindSentence(
    rows.filter(({ status }) => status === 'gap'),
    { detailed, rows },
  ),
  `It leaves ${count(rows, 'out of scope')} out of scope.`,
];

/** What a status says, and what unverified means. */
const legend = (name) => [
  `Status shows how trialkit compares with ${name}:`,
  '',
  `- **ahead**: trialkit does it in its open-source packages. The cited ${name} sources show nothing equal, or show it only with an account.`,
  '- **parity**: both do it at a similar level.',
  `- **gap**: ${name} does it and trialkit does not yet. The status links the plan, or says planned.`,
  `- **out of scope**: ${name} does it. trialkit leaves it to other tools by design ([non-goals](design.md#3-goals-and-non-goals)).`,
  '',
  '(unverified) marks a claim that the cited source did not establish, such as a feature that was not found. It does not prove that the feature is absent. It also marks a trialkit claim about work that is not merged: only the pull request states it, so the claim stays unverified until the pull request merges.',
  '',
];

/** The matrix of one tool in `features`, then the evidence of each row. */
function matrixSection(name, entries) {
  const rows = Object.values(entries);
  return [
    `## ${matrixTitle(name)}`,
    '',
    `${rows.length} features with sources. ${statusSentences(rows, { detailed: true }).join(' ')}`,
    '',
    ...legend(name),
    ...groupTables(name, rows, 3),
    `### Evidence for the matrix against ${name}`,
    '',
    evidenceTable(name, rows),
    '',
  ];
}

/** Every stored fact of a tool, including additional release notes, with its own evidence. */
const toolSection = ({ name, facts }) => [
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
];

const updatingTheEvidence = [
  '## Updating the evidence',
  '',
  'The generator and `pnpm check:docs` use local JSON only. They do not refresh facts or make network requests. A person must retrieve the package metadata and feature documentation, record each source URL, retrieval date and measurement method, and set `verified` to false for anything not established. Then run `pnpm docs:comparison`.',
  '',
  'An optional `short` label keeps a README cell concise; `value` keeps the full claim and its evidence here. The README shows `?` for an unverified fact and puts trialkit first in bold.',
  '',
  'A verified `deprecation` fact marks its tool in the README table with its `short` label, which holds the date, and links its source.',
  '',
  'For npm metadata, read `https://registry.npmjs.org/<package>/latest` (encode a scoped slash as `%2f`), then record the version-specific URL. Keep prerelease and website release claims separate from `latest`. Count only `dependencies` keys and read the exact `peerDependencies.vitest` field; a Vitest dependency is not a peer.',
  '',
  'An install count has one basis: the packages that the tool adds to a project that already has Vitest. Use npm 11. Set `preinstalled` on the `installPackages` fact to the Vitest that you installed first (`vitest@5.1.2`), or to `null` for an empty project. The generator rejects a count without it, and the `method` text must say the same (`vitest@<version> installed first` or `the project was empty`). Choose the basis by what the tool installs:',
  '',
  '- The tool needs the project to have Vitest (a peer, an optional peer or no declaration at all, as with LangSmith, Phoenix, DeepEval, Mastra, evalite and trialkit): `preinstalled` is `vitest@5.1.2`. If the peer range excludes 5.1.2 (vitest-evals needs 4.x), install the newest release in range and say why in `method`.',
  '- The tool has its own runner, an `Eval()` SDK or a CLI that runs the evals (promptfoo, braintrust): `preinstalled` is `null`. Give the count with Vitest installed first in `method` as extra evidence.',
  '- The tool bundles Vitest as a dependency (viteval): `preinstalled` is `null`, because the install adds its own Vitest copy even when the project has one. Give the count with Vitest installed first in `method` as extra evidence.',
  '',
  'Run these commands for each tool, in a new directory under the OS temporary directory:',
  '',
  '1. `mkdir <temp-dir>`, `cd <temp-dir>` and `npm init -y`. Check that `npm prefix` prints `<temp-dir>`.',
  '2. Unless `preinstalled` is `null`: `npm install --ignore-scripts --prefix <temp-dir> vitest@5.1.2`.',
  '3. `npm install --dry-run --ignore-scripts --json --prefix <temp-dir> <package>@<version>`. Record `added`. For unpublished packages, pass the tarballs of `corepack pnpm --filter <package> pack --pack-destination <dir>` (`npm pack` leaves `workspace:` ranges).',
  '4. Remove `<temp-dir>`.',
  '',
  'Record the npm and Node.js versions, the platform, the flags and the date in `method`.',
  '',
  'Unverified values remain visible. A missing repeat/error fact is not proof that a tool lacks it. Hosted history and local execution are separate facts. These are documentation checks, not live model or service tests.',
  '',
  'Each section of `features` compares trialkit with one tool from `tools` and is a matrix on this page. Each section of `checklists` has rows of the same shape and is the metric checklist page of that tool; `checklistNotes` holds the notes of that page. A row has a `feature` label, a `tool` fact, a `trialkit` fact and a `status`: `ahead`, `parity`, `gap` or `out of scope`. Both facts have the fields of any fact, and an optional `also` list adds source URLs for the same claim. Link a trialkit fact to the file of this repository that states it; its `source` is always such a file. For work that is not merged, also link its pull request in `also`, as extra evidence only, and set `verified` to false until it merges. Set `verified` to false for a feature that you did not find. A `gap` also needs a `plan`: the word `planned`, or an https link to its issue or design section. An optional `covers` is how many metrics of the other tool the row covers (default 1); give it to a row for a family of metrics, and the page and the README count rows and metrics apart. An optional `group` names the sub-heading above the row. Keep the rows of one group next to each other, because each change of `group` starts a new table. When every gap has a group, a checklist page lists the gaps by group, not by name. To compare another tool, add a section with its name.',
  '',
];

/** The Markdown of the comparison page: the notes, the matrix of each tool and the facts of each tool. */
export function renderComparisonPage(data) {
  const checklists = Object.keys(data.checklists).map(
    (name) =>
      `The ${name} metric rows are on the [${checklistTitle(name)}](${pageUrl(checklistRoute(name))}).`,
  );
  return [
    '# Tool comparison',
    '',
    `Versions, dependency counts and features of trialkit and other eval tools, each with its source, retrieval date and measurement. Snapshot: ${data.snapshot}.`,
    '',
    [
      'The data is in [comparison.json](comparison.json), and the site renders it when it builds.',
      ...checklists,
    ].join(' '),
    '',
    ...(data.notes.length === 0
      ? []
      : ['## Notes', '', ...data.notes.flatMap((note) => [note, ''])]),
    ...Object.entries(data.features).flatMap(([name, entries]) => matrixSection(name, entries)),
    ...data.tools.flatMap(toolSection),
    ...updatingTheEvidence,
  ].join('\n');
}

/** The Markdown of the checklist page of `name`: one row for each metric of that tool in `checklists`. */
export function renderChecklistPage(data, name) {
  const rows = Object.values(data.checklists[name]);
  const title = checklistTitle(name);
  return [
    `# ${title}`,
    '',
    `One row for each ${name} metric, classifier and helper, or for a family of them that the row says it covers, with how trialkit compares. Snapshot: ${data.snapshot}.`,
    '',
    `${sizeOf(rows, 'metrics')} with sources. ${statusSentences(rows, { detailed: true }).join(' ')}`,
    '',
    `The [Tool comparison](${pageUrl(comparisonRoute)}) has the versions, the notes, the other ${name} rows and the method. The data is in [comparison.json](comparison.json).`,
    '',
    ...(data.checklistNotes[name] ?? []).flatMap((note) => [note, '']),
    ...legend(name),
    ...groupTables(name, rows, 2),
    `## Evidence for the ${title}`,
    '',
    evidenceTable(name, rows),
    '',
  ].join('\n');
}

/**
 * The pages that `data` makes on the site, each as `{ route, label, markdown }`: the route of the
 * page, its name in the sidebar and its Markdown. `site/scripts/generate.mjs` writes them.
 */
export function renderComparisonPages(data) {
  return [
    { route: comparisonRoute, label: 'Tool comparison', markdown: renderComparisonPage(data) },
    ...Object.keys(data.checklists).map((name) => ({
      route: checklistRoute(name),
      label: checklistTitle(name),
      markdown: renderChecklistPage(data, name),
    })),
  ];
}

/** The README line for one matrix or checklist: what it is, how many rows, and the count of each status. */
const readmeBullet = (title, url, rows, noun) =>
  `- [${title}](${url}): ${sizeOf(rows, noun)} with sources. ${statusSentences(rows).join(' ')}`;

/** The compact README block: the footprint table and a link to each page. The pages keep the evidence. */
export function renderComparison(data) {
  const tools = [
    ...data.tools.filter(({ name }) => name === 'trialkit'),
    ...data.tools.filter(({ name }) => name !== 'trialkit'),
  ];
  const rows = tools.map((tool) => {
    const { name, facts } = tool;
    const row = [
      toolName(tool),
      `${brief(facts.runner)} (${brief(facts.languages)})`,
      brief(facts.repeat),
      brief(facts.outcome),
      `${brief(facts.history)}; ${brief(facts.hosted)}`,
      `${brief(facts.dependencies)} / ${brief(facts.installPackages)}`,
    ];
    return name === 'trialkit' ? row.map((value) => `**${value}**`) : row;
  });
  const keys = ['runner', 'languages', 'repeat', 'outcome', 'history', 'hosted', 'installPackages'];
  return formatWithBiome(
    [
      `Documented features and npm footprint, retrieved ${dates(data, keys)}. **?** means not established by the source, not absent. npm counts are direct dependencies / packages that a fresh \`npm install\` adds to a project that already has Vitest, including resolved peers. A tool that brings its own runner was measured in an empty project. — is a Python distribution. [Versions, methods and evidence](${pageUrl(comparisonRoute)}).`,
      '',
      table(
        ['Tool', 'Runs in', 'Repeats', 'Error / fail', 'Results / service', 'npm deps / installed'],
        rows,
      ),
      '',
      ...Object.entries(data.features).map(([name, entries]) =>
        readmeBullet(
          matrixTitle(name),
          pageUrl(comparisonRoute, anchor(matrixTitle(name))),
          Object.values(entries),
          'features',
        ),
      ),
      ...Object.entries(data.checklists).map(([name, entries]) =>
        readmeBullet(
          checklistTitle(name),
          pageUrl(checklistRoute(name)),
          Object.values(entries),
          'metrics',
        ),
      ),
      '',
    ].join('\n'),
    'README.md',
  );
}

const isInstallCount = ({ value }) => typeof value === 'number' || /^\d+ packages/.test(value);

/** What a method text says was installed first: `vitest@<version>`, `null` for an empty project. */
function statedBasis(method) {
  const version = /(vitest@\S+) installed first/.exec(method)?.[1];
  if (version !== undefined) return version;
  return /the project was empty/.test(method) ? null : undefined;
}

function installBasisProblem(name, fact) {
  const where = `${name} installPackages`;
  if (!isInstallCount(fact)) {
    return Object.hasOwn(fact, 'preinstalled')
      ? `${where}: preinstalled is only for an npm count`
      : undefined;
  }
  const { preinstalled, method } = fact;
  if (preinstalled !== null && !/^vitest@\d+\.\d+\.\d+$/.test(preinstalled)) {
    return `${where}: preinstalled must be vitest@<version> or null, got ${preinstalled}`;
  }
  if (statedBasis(method) === preinstalled) return undefined;
  const wanted =
    preinstalled === null ? 'the project was empty' : `${preinstalled} installed first`;
  return `${where}: preinstalled is ${preinstalled}, so method must say "${wanted}"`;
}

/** The npm install counts whose basis is missing or contradicts their method text. */
export function installBasisProblems(data) {
  return data.tools
    .filter(({ facts }) => facts.installPackages !== undefined)
    .map(({ name, facts }) => installBasisProblem(name, facts.installPackages))
    .filter((problem) => problem !== undefined);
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
  const basisProblems = installBasisProblems(data);
  if (basisProblems.length > 0) throw new Error(basisProblems.join('; '));
  const from = starts[0].index + starts[0][0].length;
  const to = ends[0].index;
  return `${text.slice(0, from)}\n\n${renderComparison(data)}\n${text.slice(to)}`;
}

/** The read-only current-block check used by check-docs.mjs. */
export function comparisonProblems({ data = loadData(), readme = join(root, 'README.md') } = {}) {
  try {
    const source = read(readme);
    if (updateComparison(source, data) === source) return [];
    return [`${readme}: comparison block is out of date: run pnpm docs:comparison`];
  } catch (error) {
    return [`${readme}: ${error.message}`];
  }
}

if (import.meta.main) {
  const data = loadData();
  if (process.argv.includes('--check')) {
    const problems = comparisonProblems({ data });
    for (const problem of problems) console.log(problem);
    process.exitCode = problems.length > 0 ? 1 : 0;
  } else if (process.argv.length > 2) {
    throw new Error(
      'Use node scripts/comparison.mjs [--check]. Evidence refresh is manual; see "Updating the evidence" on the comparison page, which the site renders from docs/comparison.json.',
    );
  } else {
    const readme = join(root, 'README.md');
    const source = read(readme);
    const updated = updateComparison(source, data);
    if (updated !== source) writeFileSync(readme, updated);
  }
}
