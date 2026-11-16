// Checks that the docs name what the repository contains. It catches a new package, fixture, event,
// top-level directory or check step that nobody documented, a link or a heading in the Markdown
// that the site cannot follow, a README that the home page cannot read, a report block (see
// reports.mjs) that nobody refreshed after its history changed, a TypeScript block of the docs that
// does not compile (see check-doc-code.mjs), a Python block that does not type-check (see
// check-doc-code-python.mjs), and an AGENTS.md that a tool would cut or never
// read (see `agentsProblems`). It also fails for a data file of `examples/` or `spec/` that holds a
// path of a local machine (see local-paths.mjs). It does not check prose; AGENTS.md lists which
// docs to update when a file changes. The rules are functions of the root of a repository, and
// `test/check-docs.test.mjs` feeds each one a bad repository.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { docCodeProblems } from './check-doc-code.mjs';
import { pythonDocCodeProblems } from './check-doc-code-python.mjs';
import { comparisonProblems } from './comparison.mjs';
import { localPathProblems } from './local-paths.mjs';
import { reportProblems } from './reports.mjs';

const repoRoot = join(import.meta.dirname, '..');

/** Folders that no table of the docs has to list: Git itself and installed packages. */
const NOT_LISTED = new Set(['.git', 'node_modules']);

/** The problem `text` when `ok` is false: a list of one text, or of none. */
const problem = (ok, text) => (ok ? [] : [text]);

/** The most bytes of AGENTS.md files that Codex reads together (`project_doc_max_bytes`, 32 KiB). */
const AGENTS_LIMIT = 32 * 1024;

/** The files of the repository at `root` that Git tracks or would add, as paths with `/`. */
function trackedFiles(root) {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return listed.split('\0').filter((file) => file !== '' && existsSync(join(root, file)));
}

/** The directories at the top of a repository that hold one of `files`, without `NOT_LISTED`. */
function directoriesOf(files) {
  const names = files
    .filter((file) => file.includes('/'))
    .map((file) => file.slice(0, file.indexOf('/')));
  return [...new Set(names)].filter((name) => !NOT_LISTED.has(name)).sort();
}

/**
 * The directories at the top of the repository at `root` that hold a file that Git tracks or would
 * add, without `NOT_LISTED`. A new `benchmarks/` is here as soon as it has a file, before a commit.
 */
export function topLevelDirectories(root = repoRoot) {
  return directoriesOf(trackedFiles(root));
}

/** The files that the rules compare, read from the repository at `root`. */
function readDocs(root) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const files = trackedFiles(root);
  // The contracts of the spec: each Markdown file below spec/, but not the rules for agents.
  const specDocs = readdirSync(join(root, 'spec'), { recursive: true })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.md') && !/(^|\/)(AGENTS|CLAUDE)\.md$/.test(file))
    .map((file) => read(`spec/${file}`))
    .join('\n');
  const design = read('docs/design.md');
  const packages = design.slice(
    design.indexOf('## 5. Architecture'),
    design.indexOf('## 6. Core API'),
  );
  return {
    root,
    read,
    files,
    list: (dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []),
    // The folders only: a file such as packages/AGENTS.md is not a package.
    folders: (dir) =>
      existsSync(join(root, dir))
        ? readdirSync(join(root, dir), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
        : [],
    contributing: read('CONTRIBUTING.md'),
    specDocs,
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
function packageProblems({ root, read, folders, listed }) {
  const typescript = folders('packages').flatMap((dir) => {
    const { name } = JSON.parse(read(join('packages', dir, 'package.json')));
    const own = posix.join('packages', dir, 'README.md');
    const title = existsSync(join(root, own)) ? read(own).split(/\r?\n/, 1)[0] : undefined;
    return [
      ...problem(title === `# ${name}`, `${own}: missing, or its title is not "# ${name}"`),
      ...problem(listed(name), `docs/design.md §5: package list has no line for ${name}`),
    ];
  });
  const python = folders('python').flatMap((dir) => {
    const name = /^name = "([^"]+)"/m.exec(read(join('python', dir, 'pyproject.toml')))?.[1];
    return problem(name && listed(name), `docs/design.md §5: package list has no line for ${name}`);
  });
  return [...typescript, ...python];
}

/** Each file of the spec is named in a contract file of spec/ (a Markdown file there). */
function specFileProblems({ list, specDocs }) {
  return ['fixtures', 'schemas', 'judge-templates', 'generation-templates'].flatMap((dir) =>
    list(join('spec', dir)).flatMap((file) =>
      problem(specDocs.includes(file), `spec/: no Markdown file names ${dir}/${file}`),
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

/** Each top-level directory that Git knows is in the layout table of CONTRIBUTING.md. */
function layoutProblems({ root, files, contributing }) {
  const directories = directoriesOf(files);
  return [
    ...problem(directories.length > 0, `Git lists no directory at the top of ${root}`),
    ...directories.flatMap((dir) =>
      problem(
        contributing.includes(`| \`${dir}/\``),
        `CONTRIBUTING.md: layout table has no ${dir}/`,
      ),
    ),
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
 * The AGENTS.md files of the repository at `root`: the one at the root and one in some areas.
 * Codex reads the files from the root down to its working folder and keeps the first 32 KiB of
 * them together, so a long root file hides the files below it. Claude Code reads CLAUDE.md, so each
 * AGENTS.md has a CLAUDE.md that only imports it. A tool that starts at the root does not load a
 * file below it, so the root file names each one. Returns one text for each problem.
 */
export function agentsProblems(root = repoRoot) {
  const nested = trackedFiles(root)
    .filter((file) => file.endsWith('/AGENTS.md') && !NOT_LISTED.has(file.split('/', 1)[0]))
    .sort();
  const agents = ['AGENTS.md', ...nested];
  const texts = new Map(agents.map((file) => [file, readFileSync(join(root, file), 'utf8')]));
  // What Codex reads for a working folder in the folder of `file`: the AGENTS.md files of that
  // folder and of every folder above it.
  const readFor = (file) =>
    agents.filter((other) => {
      const folder = posix.dirname(other);
      return folder === '.' || `${posix.dirname(file)}/`.startsWith(`${folder}/`);
    });
  return agents.flatMap((file) => {
    const total = readFor(file).reduce(
      (sum, other) => sum + Buffer.byteLength(texts.get(other)),
      0,
    );
    const claude = posix.join(posix.dirname(file), 'CLAUDE.md');
    const claudeText = existsSync(join(root, claude))
      ? readFileSync(join(root, claude), 'utf8')
      : '';
    return [
      ...problem(
        total <= AGENTS_LIMIT,
        `${file}: it and the AGENTS.md files above it hold ${total} bytes; Codex reads ${AGENTS_LIMIT} (32 KiB) at most`,
      ),
      ...problem(
        file === 'AGENTS.md' || texts.get('AGENTS.md').includes(file),
        `AGENTS.md: does not name ${file}`,
      ),
      ...problem(
        claudeText.trim() === '@AGENTS.md',
        `${claude}: missing, or it holds more than "@AGENTS.md"`,
      ),
    ];
  });
}

/**
 * The links and headings of the Markdown at `root` that the site cannot follow, and the README
 * shape that its home page needs, one text for each. The site makes its pages from this Markdown
 * (`site/scripts/generate.mjs`), and fails its build for the same problems; this asks the same
 * code, in a temporary folder and without Astro, so that `pnpm check` finds a renamed heading
 * before the site workflow does.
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
    // Each AGENTS.md: it fits the limit of Codex, the root file names it, and a CLAUDE.md imports it.
    ...agentsProblems(),
    // Each report block that a doc shows: the text that `trialkit report` writes now (needs `pnpm build`).
    ...reportProblems(),
    ...comparisonProblems(),
    // Each TypeScript block of the README, the guide, the migration notes, the design and the READMEs
    // of the packages compiles (needs `pnpm build`).
    ...docCodeProblems(),
    // Each Python block of the guide, the migration notes and the READMEs of the Python packages
    // type-checks with `mypy --strict` (needs `uv sync`).
    ...pythonDocCodeProblems(),
    // Each JSON and JSON Lines file of examples/ and spec/: no path of the machine that made it.
    ...localPathProblems(),
    ...(await siteLinkProblems()),
  ];
  for (const text of problems) console.log(`✗ ${text}`);
  if (problems.length === 0) {
    console.log('✓ docs name every package, spec file, event, directory and check step');
    console.log(
      '✓ the AGENTS.md files fit in 32 KiB, are named in the root file and have a CLAUDE.md',
    );
    console.log('✓ every report block is current');
    console.log('✓ the README comparison block is current');
    console.log('✓ every TypeScript block of the docs and package READMEs compiles');
    console.log('✓ every Python block of the docs and package READMEs type-checks');
    console.log('✓ no data file of the examples and the spec names a local path');
    console.log('✓ every link and heading in the Markdown of the site resolves');
  }
  process.exitCode = problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
