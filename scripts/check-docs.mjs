// Checks that the docs name what the repository contains. It catches a new package, fixture, event,
// top-level directory or check step that nobody documented, a link or a heading in the Markdown
// that the site cannot follow, a README that the home page cannot read, and a report block (see
// reports.mjs) that nobody refreshed after its history changed. It also fails for a data file of
// `examples/` or `spec/` that holds a path of a local machine (see local-paths.mjs). It does not
// check prose; AGENTS.md lists which docs to update when a file changes. The rules are functions
// of the root of a repository, and `test/check-docs.test.mjs` feeds each one a bad repository.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { comparisonProblems } from './comparison.mjs';
import { localPathProblems } from './local-paths.mjs';
import { reportProblems } from './reports.mjs';

const repoRoot = join(import.meta.dirname, '..');

/** Folders that no table of the docs has to list: Git itself and installed packages. */
const NOT_LISTED = new Set(['.git', 'node_modules']);

/** The problem `text` when `ok` is false: a list of one text, or of none. */
const problem = (ok, text) => (ok ? [] : [text]);

/**
 * The directories at the top of the repository at `root` that hold a file that Git tracks or would
 * add, without `NOT_LISTED`. A new `benchmarks/` is here as soon as it has a file, before a commit.
 */
export function topLevelDirectories(root = repoRoot) {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const names = listed
    .split('\0')
    .filter((file) => file.includes('/') && existsSync(join(root, file)))
    .map((file) => file.slice(0, file.indexOf('/')));
  return [...new Set(names)].filter((name) => !NOT_LISTED.has(name)).sort();
}

/** The files that the rules compare, read from the repository at `root`. */
function readDocs(root) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const design = read('docs/design.md');
  const packages = design.slice(
    design.indexOf('## 5. Architecture'),
    design.indexOf('## 6. Core API'),
  );
  return {
    root,
    read,
    list: (dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []),
    contributing: read('CONTRIBUTING.md'),
    agents: read('AGENTS.md'),
    specReadme: read('spec/README.md'),
    design,
    // A row of a package table in design §5 starts with the name of the package. (A search of the
    // whole section would find `trialkit`, the name of the CLI, in any line.)
    listed: (name) => {
      const row = new RegExp(
        `^\\|\\s*\`?${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\`?\\s*\\|`,
      );
      return packages.split(/\r?\n/).some((line) => row.test(line));
    },
  };
}

/** Each TypeScript package has its own README, and each package has a line in the design. */
function packageProblems({ root, read, list, listed }) {
  const typescript = list('packages').flatMap((dir) => {
    const { name } = JSON.parse(read(join('packages', dir, 'package.json')));
    const own = posix.join('packages', dir, 'README.md');
    const title = existsSync(join(root, own)) ? read(own).split(/\r?\n/, 1)[0] : undefined;
    return [
      ...problem(title === `# ${name}`, `${own}: missing, or its title is not "# ${name}"`),
      ...problem(listed(name), `docs/design.md §5: package list has no line for ${name}`),
    ];
  });
  const python = list('python').flatMap((dir) => {
    const name = /^name = "([^"]+)"/m.exec(read(join('python', dir, 'pyproject.toml')))?.[1];
    return problem(name && listed(name), `docs/design.md §5: package list has no line for ${name}`);
  });
  return [...typescript, ...python];
}

/** Each spec file is named in spec/README.md. */
function specFileProblems({ list, specReadme }) {
  return ['fixtures', 'schemas', 'judge-templates', 'generation-templates'].flatMap((dir) =>
    list(join('spec', dir)).flatMap((file) =>
      problem(specReadme.includes(file), `spec/README.md: does not name ${dir}/${file}`),
    ),
  );
}

/**
 * Each event type is in the JSON Schema and in the design's event table. A regular expression
 * finds the types, so a change to the way that events.ts writes them must not leave the check
 * empty: finding none is a problem.
 */
function eventProblems({ read, design }) {
  const events = read('packages/core/src/events.ts');
  const schema = read('spec/schemas/events.schema.json');
  const types = [...events.matchAll(/type: '(\w+)';/g)].map(([, type]) => type);
  return [
    ...problem(
      types.length > 0,
      "packages/core/src/events.ts: found no event type (`type: 'Name';`)",
    ),
    ...types.flatMap((type) => [
      ...problem(
        schema.includes(`"const": "${type}"`),
        `spec/schemas/events.schema.json: no ${type} event`,
      ),
      ...problem(
        new RegExp(`\\|\\s*\`?${type}\`?\\s*\\|`).test(design),
        `docs/design.md §11: event table has no ${type}`,
      ),
    ]),
  ];
}

/** Each top-level directory that Git knows is in the layout table of CONTRIBUTING.md and in AGENTS.md. */
function layoutProblems({ root, contributing, agents }) {
  const directories = topLevelDirectories(root);
  return [
    ...problem(directories.length > 0, `Git lists no directory at the top of ${root}`),
    ...directories.flatMap((dir) => [
      ...problem(
        contributing.includes(`| \`${dir}/\``),
        `CONTRIBUTING.md: layout table has no ${dir}/`,
      ),
      ...problem(agents.includes(`${dir}/`), `AGENTS.md: does not mention ${dir}/`),
    ]),
  ];
}

/** Each step of `pnpm check` is in the check table of CONTRIBUTING.md. */
function stepProblems({ read, contributing }) {
  const { scripts } = JSON.parse(read('package.json'));
  return [...scripts.check.matchAll(/pnpm ([\w:-]+)/g)].flatMap(([, step]) =>
    problem(
      contributing.includes(`| ${step} `),
      `CONTRIBUTING.md: check table has no ${step} step`,
    ),
  );
}

/**
 * What the docs of the repository at `root` do not name: a package, a spec file, an event, a
 * top-level directory or a step of `pnpm check`. Returns one text for each problem.
 */
export function nameProblems(root = repoRoot) {
  const docs = readDocs(root);
  return [
    ...packageProblems(docs),
    ...specFileProblems(docs),
    ...eventProblems(docs),
    ...layoutProblems(docs),
    ...stepProblems(docs),
  ];
}

/**
 * The links and headings of the Markdown at `root` that the site cannot follow, and the README
 * shape that its home page needs, one text for each. The site makes its pages from this Markdown
 * (`site/scripts/generate.mjs`), and fails its build for the same problems; this asks the same
 * code, in a temporary folder and without Astro, so that `pnpm check` finds a renamed heading
 * before the site workflow does. A draft post of the blog is not built, so it is not checked
 * here: the site build checks its links when the post is published (`starlight-links-validator`).
 */
export async function siteLinkProblems(root = repoRoot) {
  const { generate } = await import('../site/scripts/generate.mjs');
  const out = mkdtempSync(join(tmpdir(), 'trialkit-check-docs-'));
  try {
    generate({ root, out: join(out, 'docs'), landing: join(out, 'landing.json') });
    return [];
  } catch (error) {
    // The message lists the links, one for each line after the first.
    const [first, ...lines] = (error instanceof Error ? error.message : String(error)).split('\n');
    return lines.length > 0 ? lines.map((line) => line.trim()) : [first];
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

async function main() {
  const problems = [
    ...nameProblems(),
    // Each report block that a doc shows: the text that `trialkit report` writes now (needs `pnpm build`).
    ...reportProblems(),
    ...comparisonProblems(),
    // Each JSON and JSON Lines file of examples/ and spec/: no path of the machine that made it.
    ...localPathProblems(),
    ...(await siteLinkProblems()),
  ];
  for (const text of problems) console.log(`✗ ${text}`);
  if (problems.length === 0) {
    console.log('✓ docs name every package, spec file, event, directory and check step');
    console.log('✓ every report block is current');
    console.log('✓ the comparison block and page are current');
    console.log('✓ no data file of the examples and the spec names a local path');
    console.log('✓ every link and heading in the Markdown of the site resolves');
  }
  process.exitCode = problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
