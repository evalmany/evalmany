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
    ...new Set(
      data.tools.flatMap(({ facts }) => [
        ...keys.map((key) => facts[key].retrieved),
        ...measuredEcosystems(facts).map(
          (ecosystem) => facts[ecosystems[ecosystem].install].retrieved,
        ),
      ]),
    ),
  ].sort();
  return values.length === 1 ? values[0] : `${values[0]} to ${values.at(-1)}`;
}

/**
 * How the counts of each package ecosystem are stored and measured: the facts of the direct
 * dependencies and of the install, the runner that a project has before the install, and the name
 * of a project without it. A tool has the facts of each ecosystem that it shows.
 */
const ecosystems = {
  npm: {
    dependencies: 'dependencies',
    install: 'installPackages',
    runner: 'vitest',
    empty: 'empty project',
  },
  pypi: {
    dependencies: 'pypiDependencies',
    install: 'pypiInstallPackages',
    runner: 'pytest',
    empty: 'empty venv',
  },
};

/** The basis of an install count, from its `preinstalled`: "empty venv" or "pytest 9.2.0 installed first". */
const basisOf = ({ ecosystem, preinstalled }) => {
  const { runner, empty } = ecosystems[ecosystem];
  return preinstalled === null
    ? empty
    : `${runner} ${preinstalled.slice(runner.length + 1)} installed first`;
};
const measuredEcosystems = (facts) =>
  Object.keys(ecosystems).filter((ecosystem) => facts[ecosystems[ecosystem].install] !== undefined);

/** How a feature row compares evalmany with another tool. */
export const featureStatuses = ['ahead', 'parity', 'gap', 'out of scope'];

// The anchor that GitHub and the site give to a heading.
const anchor = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replaceAll(' ', '-');
const matrixTitle = (name) => `${name}: features`;
const evidenceTitle = (name) => `${name}: evidence`;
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
    ['Feature', 'Status', cell(name), 'evalmany'],
    rows.map((row) => [
      cell(row.feature),
      statusCell(row),
      factCell(row.tool),
      factCell(row.evalmany),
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
      evidenceRow(row.feature, 'evalmany', row.evalmany),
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
  `evalmany is ahead on ${count(rows, 'ahead')} and at parity on ${count(rows, 'parity')}${bundled(rows) ? ' rows' : ''}.`,
  ...behindSentence(
    rows.filter(({ status }) => status === 'gap'),
    { detailed, rows },
  ),
  `It leaves ${count(rows, 'out of scope')} out of scope.`,
];

/** What a status says, and what unverified means. */
const legend = (name) => [
  `Status shows how evalmany compares with ${name}:`,
  '',
  `- **ahead**: evalmany does it in its open-source packages. The cited ${name} sources show nothing equal, or show it only with an account.`,
  '- **parity**: both do it at a similar level.',
  `- **gap**: ${name} does it and evalmany does not yet. The status links the plan, or says planned.`,
  `- **out of scope**: ${name} does it. evalmany leaves it to other tools by design ([non-goals](design.md#3-goals-and-non-goals)).`,
  '',
  '(unverified) marks a claim that the cited source did not establish, such as a feature that was not found. It does not prove that the feature is absent. It also marks an evalmany claim about work that is not merged: only the pull request states it, so the claim stays unverified until the pull request merges.',
  '',
];

/** The matrix of one tool in `features`, then the evidence of each row, as sections of "Detailed comparison". */
function matrixSection(name, entries) {
  const rows = Object.values(entries);
  return [
    `### ${matrixTitle(name)}`,
    '',
    `${rows.length} features with sources. ${statusSentences(rows, { detailed: true }).join(' ')}`,
    '',
    ...legend(name),
    ...groupTables(name, rows, 4),
    `### ${evidenceTitle(name)}`,
    '',
    evidenceTable(name, rows),
    '',
  ];
}

/** The matrix and evidence sections of every tool in `features`, under one heading. */
const detailedComparison = (features) =>
  Object.keys(features).length === 0
    ? []
    : [
        '## Detailed comparison',
        '',
        ...Object.entries(features).flatMap(([name, entries]) => matrixSection(name, entries)),
      ];

/** What a fact measured. An install count says first what the project had before the install. */
const measurement = (fact) =>
  fact.ecosystem === undefined ? fact.method : `Basis: ${basisOf(fact)}. ${fact.method}`;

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
      cell(measurement(fact)),
    ]),
  ),
  '',
];

const updatingTheEvidence = [
  '## Updating the evidence',
  '',
  'The generator and `pnpm check:docs` use local JSON only. They do not refresh facts or make network requests. A person must retrieve the package metadata and feature documentation, record each source URL, retrieval date and measurement method, and set `verified` to false for anything not established. Then run `pnpm docs:comparison`.',
  '',
  'An optional `short` label keeps a README cell concise; `value` keeps the full claim and its evidence here. The README shows `?` for an unverified fact and puts evalmany first in bold.',
  '',
  'A verified `deprecation` fact marks its tool in the README table with its `short` label, which holds the date, and links its source.',
  '',
  'For npm metadata, read `https://registry.npmjs.org/<package>/latest` (encode a scoped slash as `%2f`), then record the version-specific URL. Keep prerelease and website release claims separate from `latest`. Count only `dependencies` keys and read the exact `peerDependencies.vitest` field; a Vitest dependency is not a peer.',
  '',
  'An install count has one basis: the packages that the tool adds to a project that already has its runner, Vitest for npm and pytest for PyPI. Set `ecosystem` on the `installPackages` fact (`npm`) or the `pypiInstallPackages` fact (`pypi`); each comes with the `dependencies` or `pypiDependencies` fact. Show npm for every tool that has an npm package, even if it also ships a Python package (DeepEval); show PyPI for a Python-only tool (pydantic-evals, Inspect AI); show both, npm first, for evalmany. Set `preinstalled` to the runner that you installed first (`vitest@5.1.2`, `pytest@9.2.0`), or to `null` for an empty project. The generator rejects a count with no `ecosystem` or `method`, or with a `preinstalled` of the other ecosystem. This page prints the basis from `ecosystem` and `preinstalled`, so `method` does not restate it: it holds the versions, the flags and the extra counts. Choose the basis by what the tool installs:',
  '',
  '- The tool needs the project to have the runner (a peer, an optional peer or no declaration at all, as with LangSmith, Phoenix, DeepEval, Mastra, evalite and evalmany): `preinstalled` is the runner. If the peer range excludes the runner (vitest-evals needs Vitest 4.x), install the newest release in range and say why in `method`.',
  '- The tool has its own runner, an `Eval()` SDK or a CLI that runs the evals (promptfoo, braintrust, pydantic-evals, Inspect AI): `preinstalled` is `null`. Give the count with the runner installed first in `method` as extra evidence.',
  '- The tool bundles Vitest as a dependency (viteval): `preinstalled` is `null`, because the install adds its own Vitest copy even when the project has one. Give the count with Vitest installed first in `method` as extra evidence.',
  '',
  'For npm, run these commands for each tool, in a new directory under the OS temporary directory. Use npm 11.',
  '',
  '1. `mkdir <temp-dir>`, `cd <temp-dir>` and `npm init -y`. Check that `npm prefix` prints `<temp-dir>`.',
  '2. Unless `preinstalled` is `null`: `npm install --ignore-scripts --prefix <temp-dir> vitest@5.1.2`.',
  '3. `npm install --dry-run --ignore-scripts --json --prefix <temp-dir> <package>@<version>`. Record `added`. For unpublished packages, pass the tarballs of `corepack pnpm --filter <package> pack --pack-destination <dir>` (`npm pack` leaves `workspace:` ranges).',
  '4. Remove `<temp-dir>`.',
  '',
  'Record the npm and Node.js versions, the platform, the flags and the date in `method`.',
  '',
  'For PyPI, read `https://pypi.org/pypi/<package>/<version>/json`. `pypiDependencies` counts the `info.requires_dist` entries that have no extra and no environment marker that excludes CPython 3.12 on the measuring platform; name the entries that this rule drops, such as optional extras, in `method`. Then run these commands for each tool, in a new directory under the OS temporary directory. Use uv.',
  '',
  '1. `uv venv --python 3.12 <temp-dir>/venv`. Never use a repository or user environment.',
  '2. Unless `preinstalled` is `null`: `uv pip install --python <temp-dir>/venv pytest==9.2.0`.',
  '3. `uv pip install --python <temp-dir>/venv --dry-run <package>==<version>`. Record the "Would install" count. For unpublished packages, pass the wheels of `uv build --wheel --out-dir <dir> python/<package>`.',
  '4. Remove `<temp-dir>`.',
  '',
  'Record the uv and CPython versions, the platform and the date in `method`.',
  '',
  'Unverified values remain visible. A missing repeat/error fact is not proof that a tool lacks it. Hosted history and local execution are separate facts. These are documentation checks, not live model or service tests.',
  '',
  'Each section of `features` compares evalmany with one tool from `tools`. The page shows it under the heading "Detailed comparison", as the sections "<tool>: features" (the matrix) and "<tool>: evidence". Each section of `checklists` has rows of the same shape and is the metric checklist page of that tool; `checklistNotes` holds the notes of that page. A row has a `feature` label, a `tool` fact, an `evalmany` fact and a `status`: `ahead`, `parity`, `gap` or `out of scope`. Both facts have the fields of any fact, and an optional `also` list adds source URLs for the same claim. Link an evalmany fact to the file of this repository that states it; its `source` is always such a file. For work that is not merged, also link its pull request in `also`, as extra evidence only, and set `verified` to false until it merges. Set `verified` to false for a feature that you did not find. A `gap` also needs a `plan`: the word `planned`, or an https link to its issue or design section. An optional `covers` is how many metrics of the other tool the row covers (default 1); give it to a row for a family of metrics, and the page and the README count rows and metrics apart. An optional `group` names the sub-heading above the row. Keep the rows of one group next to each other, because each change of `group` starts a new table. When every gap has a group, a checklist page lists the gaps by group, not by name. To compare another tool, add a section with its name.',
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
    `Versions, dependency counts and features of evalmany and other eval tools, each with its source, retrieval date and measurement. Snapshot: ${data.snapshot}.`,
    '',
    [
      'The data is in [comparison.json](comparison.json), and the site renders it when it builds.',
      ...checklists,
    ].join(' '),
    '',
    ...(data.notes.length === 0
      ? []
      : ['## Notes', '', ...data.notes.flatMap((note) => [note, ''])]),
    ...detailedComparison(data.features),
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
    `One row for each ${name} metric, classifier and helper, or for a family of them that the row says it covers, with how evalmany compares. Snapshot: ${data.snapshot}.`,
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
    ...data.tools.filter(({ name }) => name === 'evalmany'),
    ...data.tools.filter(({ name }) => name !== 'evalmany'),
  ];
  const rows = tools.map((tool) => {
    const { name, facts } = tool;
    const row = [
      toolName(tool),
      `${brief(facts.runner)} (${brief(facts.languages)})`,
      brief(facts.repeat),
      brief(facts.outcome),
      `${brief(facts.history)}; ${brief(facts.hosted)}`,
      measuredEcosystems(facts)
        .map((ecosystem) => {
          const { dependencies, install } = ecosystems[ecosystem];
          return `${brief(facts[dependencies])} / ${brief(facts[install])}`;
        })
        .join(' · '),
    ];
    return name === 'evalmany' ? row.map((value) => `**${value}**`) : row;
  });
  const keys = ['runner', 'languages', 'repeat', 'outcome', 'history', 'hosted'];
  return formatWithBiome(
    [
      `Documented features and package footprint, retrieved ${dates(data, keys)}. **?** means not established by the source, not absent. Counts are direct dependencies / packages that a fresh install adds to a project that already has its runner (Vitest for npm, pytest for PyPI). A tool that brings its own runner was measured in an empty project. evalmany shows npm, then PyPI; a Python-only tool shows PyPI. The evalmany counts exclude the CLI. [Versions, methods and evidence](${pageUrl(comparisonRoute)}).`,
      '',
      table(
        ['Tool', 'Runs in', 'Repeats', 'Error / fail', 'Results / service', 'deps / installed'],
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

/** The install fact of `ecosystem`: it names its ecosystem, a count, its basis and how it was measured. */
function installBasisProblem(name, ecosystem, fact) {
  const { install, runner } = ecosystems[ecosystem];
  const where = `${name} ${install}`;
  if (fact.ecosystem !== ecosystem) {
    return `${where}: ecosystem must be ${ecosystem}, got ${fact.ecosystem}`;
  }
  if (!isInstallCount(fact)) return `${where}: value must be a count, got ${fact.value}`;
  const { preinstalled } = fact;
  if (preinstalled !== null && !new RegExp(`^${runner}@\\d+\\.\\d+\\.\\d+$`).test(preinstalled)) {
    return `${where}: preinstalled must be ${runner}@<version> or null, got ${preinstalled}`;
  }
  if (typeof fact.method !== 'string' || fact.method === '') return `${where}: needs a method`;
  return undefined;
}

/** An ecosystem has its install and dependencies facts together; evalmany has every ecosystem. */
function ecosystemProblem(name, ecosystem, facts) {
  const { install, dependencies } = ecosystems[ecosystem];
  const missing = [install, dependencies].filter((key) => facts[key] === undefined);
  if (missing.length === 0) return installBasisProblem(name, ecosystem, facts[install]);
  if (missing.length === 1 || name === 'evalmany') {
    return `${name}: needs ${install} and ${dependencies}; missing ${missing.join(' and ')}`;
  }
  return undefined;
}

/** The install counts of a tool, or the missing pair of facts, that break the footprint rules. */
export function installBasisProblems(data) {
  return data.tools
    .flatMap(({ name, facts }) => {
      const problems = Object.keys(ecosystems).map((ecosystem) =>
        ecosystemProblem(name, ecosystem, facts),
      );
      if (
        measuredEcosystems(facts).length === 0 &&
        problems.every((problem) => problem === undefined)
      ) {
        return [`${name}: needs installPackages and dependencies, or the pypi pair`];
      }
      return problems;
    })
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
