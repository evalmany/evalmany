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

/** The compact README table, measurement notes and source links. */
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
  const notes = [
    [
      'Tool',
      ['version'],
      'Versions and prerelease status are in the full comparison. trialkit is unpublished; Evalite uses the 1.0 beta.',
    ],
    [
      'Runner / languages',
      ['runner', 'languages'],
      'Execution model and languages from the cited documentation, not a compatibility test.',
    ],
    [
      'Repeats',
      ['repeat'],
      'Exact documented repeat option; repeats alone do not imply a verdict policy.',
    ],
    [
      'Error / fail',
      ['outcome'],
      'Documented execution-error versus quality-failure behavior; contracts differ.',
    ],
    [
      'History / hosted',
      ['history', 'hosted'],
      'Documented local storage and when a service is needed; provider API costs are separate.',
    ],
    [
      'npm footprint',
      ['vitestPeer', 'dependencies', 'installPackages'],
      'Direct dependencies / installed packages, with default optional and peer resolution in a fresh temporary directory. — means a Python distribution. Exact Vitest peer ranges and commands are in the full comparison.',
    ],
  ];
  const sources = tools.map(({ name, facts }) => {
    const urls = [...new Set(Object.values(facts).map((fact) => fact.source))];
    return `- **${cell(name)}:** ${urls.map((url, index) => `[source ${index + 1}](${url})`).join(', ')}.`;
  });
  return format(
    [
      `Snapshot: ${data.snapshot}. **?** means unverified, not absent. [Versions, peer ranges and full evidence](docs/comparison.md).`,
      '',
      table(
        [
          'Tool',
          'Runner / language',
          'Repeats',
          'Error / fail',
          'History / service',
          'npm direct / install',
        ],
        rows,
      ),
      '',
      '<details>',
      '<summary>Sources and measurement scope</summary>',
      '',
      ...notes.flatMap(([name, keys, rule]) => [
        `**${name}:** ${rule} Retrieved ${dates(data, keys)}.`,
        '',
      ]),
      ...data.notes.flatMap((note) => [note, '']),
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
      '## Updating the evidence',
      '',
      'The generator and `pnpm check:docs` use local JSON only. They do not refresh facts or make network requests. A person must retrieve the package metadata and feature documentation, record each source URL, retrieval date and measurement method, and set `verified` to false for anything not established. Then run `pnpm docs:comparison`.',
      '',
      'An optional `short` label keeps a README cell concise; `value` keeps the full claim and its evidence here. The README shows `?` for an unverified fact and puts trialkit first in bold.',
      '',
      'For npm metadata, read `https://registry.npmjs.org/<package>/latest` (encode a scoped slash as `%2f`), then record the version-specific URL. Keep prerelease and website release claims separate from `latest`. Count only `dependencies` keys and read the exact `peerDependencies.vitest` field; a Vitest dependency is not a peer.',
      '',
      'For install counts, create a new directory under the OS temporary directory and run `npm install --dry-run --ignore-scripts --json --prefix <temp-dir> <package>@<version>`. Record the added count, npm/Node versions, platform and flags in the fact. Do not run the measurement in this repository. Remove the temporary directory afterwards. This is a snapshot, not a lockfile or a claim about the smallest possible install.',
      '',
      'Unverified values remain visible. A missing repeat/error fact is not proof that a tool lacks it. Hosted history and local execution are separate facts. These are documentation checks, not live model or service tests.',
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
