// Builds the pages of the site from the Markdown of the repository, so that the docs have one
// source. `generate` writes the pages to the docs collection of Starlight (`src/content/docs`) and
// the copy of the landing page to `src/generated/landing.json`. They are generated files that git
// ignores: change the source, never the copy. The comparison pages have no Markdown file: they are
// made from the data (`docs/comparison.json`) by `scripts/comparison.mjs` at the root.
//
//   docs/guide.md, docs/design.md  ->  guide/, design/  (one page for each `##` section)
//   docs/migrating.md              ->  migrating
//   docs/comparison.json           ->  comparison, comparison/deepeval-checklist
//   CONTRIBUTING.md                ->  contributing
//   packages/*/README.md           ->  reference/typescript/<name>
//   python/*/README.md             ->  reference/python/<name>
//   examples/*/README.md           ->  examples/<name>
//   README.md, `## Packages`       ->  reference (the grouped package tables)
//   README.md, its top             ->  the landing page (see `landing.mjs`)
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderComparisonPages } from '../../scripts/comparison.mjs';
import { readLanding } from './landing.mjs';
import { createResolver, linkEdits } from './links.mjs';
import { applyEdits, parse, span, toText } from './markdown.mjs';
import { document, planSource, renderPlan } from './pages.mjs';
import { BRANCH, GITHUB_URL } from './repo.mjs';

/** The folder of the repository (the parent of `site/`). */
export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

const siteRoot = fileURLToPath(new URL('../', import.meta.url));

/** The docs collection of Starlight. */
const docsDir = join(siteRoot, 'src', 'content', 'docs');

/** The copy of the landing page. The home page imports it. */
const landingFile = join(siteRoot, 'src', 'generated', 'landing.json');

/** What `generate` owns in the docs collection. It replaces these, and git ignores them. */
const generatedPaths = [
  'guide',
  'design',
  'reference',
  'examples',
  'migrating.md',
  'contributing.md',
  'comparison.md',
  'comparison',
];

/** The grouped tables of `## Packages`, and the files that their links name. */
function packagesSection(readme) {
  const nodes = parse(readme).children;
  const at = nodes.findIndex(
    (node) => node.type === 'heading' && node.depth === 2 && toText(node) === 'Packages',
  );
  const following = nodes.slice(at + 1);
  const end = following.findIndex((node) => node.type === 'heading' && node.depth <= 2);
  const content = (end === -1 ? following : following.slice(0, end)).filter(
    (node) => node.type === 'heading' || node.type === 'table',
  );
  const tables = content.filter((node) => node.type === 'table');
  if (at === -1 || tables.length === 0) {
    throw new Error(
      'README.md: the reference page needs package tables in a "## Packages" section',
    );
  }
  const files = tables
    .flatMap((table) => table.children.slice(1))
    .map((row) => row.children[0].children.find((node) => node.type === 'link')?.url)
    .filter(Boolean)
    .map((url) => posix.normalize(url));
  const section = {
    type: 'root',
    children: content,
    position: { start: content[0].position.start, end: content.at(-1).position.end },
  };
  return { node: section, files };
}

/**
 * The pages that `docs/comparison.json` makes. They have no Markdown file: `markdown` is the text
 * that `scripts/comparison.mjs` renders from the data, and `file` is the data file that the pages
 * come from (their edit link and their relative links start there). A line number of a message is
 * a line of that text, so `where` names the page, not the file.
 */
function comparisonSources(root) {
  const data = JSON.parse(readFileSync(join(root, 'docs/comparison.json'), 'utf8'));
  return renderComparisonPages(data).map(({ route, label, markdown }) => ({
    file: 'docs/comparison.json',
    where: `docs/comparison.json (the page ${route})`,
    route,
    label,
    markdown,
  }));
}

/**
 * The sources that become pages. `rank` follows the README package tables; the examples
 * come in the order of their names.
 */
function sourcesOf(root, rank = []) {
  const sources = [
    { file: 'docs/guide.md', route: 'guide', split: true, label: 'Overview' },
    { file: 'docs/design.md', route: 'design', split: true, label: 'Overview' },
    { file: 'docs/migrating.md', route: 'migrating', label: 'Migrating' },
    ...comparisonSources(root),
    { file: 'CONTRIBUTING.md', route: 'contributing', label: 'Contributing' },
  ];
  for (const [dir, group, labelled] of [
    ['packages', 'reference/typescript', false],
    ['python', 'reference/python', false],
    ['examples', 'examples', true],
  ]) {
    const found = readdirSync(join(root, dir))
      .sort()
      .map((name) => ({ name, file: `${dir}/${name}/README.md` }))
      .filter(({ file }) => existsSync(join(root, file)));
    for (const [position, { name, file }] of found.entries()) {
      const listed = rank.indexOf(file);
      const order = listed === -1 ? rank.length + position : listed;
      // An example's title starts with "Example:", so the sidebar shows its folder name instead.
      sources.push({ file, route: `${group}/${name}`, order, label: labelled ? name : undefined });
    }
  }
  return sources;
}

/** The repository files that the site reads. A change to one of them changes the site. */
export function sourceFiles(root = repoRoot) {
  return [...new Set(['README.md', ...sourcesOf(root).map((source) => source.file)])];
}

/**
 * The route of every page of the site, each with the ids of its headings, for the links that name a
 * page by its public address. The home page and the packages page (`reference`) have no known ids.
 */
function routesOf(plans) {
  const routes = new Map([
    ['', null],
    ['reference', null],
  ]);
  for (const { pages } of plans) {
    for (const { route } of pages) routes.set(route, new Set());
  }
  for (const { anchors } of plans) {
    for (const { route, hash } of anchors.values()) {
      if (hash) routes.get(route).add(hash);
    }
  }
  return routes;
}

/** Reads every source and plans its pages. Nothing is written. */
function planSite(root) {
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const readme = read('README.md');
  const table = packagesSection(readme);
  const plans = sourcesOf(root, table.files).map((source) =>
    planSource(source, source.markdown ?? read(source.file)),
  );
  // The README is the home page. Its sections are not pages, so a link to one goes to GitHub.
  const pages = new Map([['README.md', { file: 'README.md', route: '', anchors: null }]]);
  for (const { spec, anchors } of plans) {
    // A page that is made from data is not its data file: a link to the file goes to GitHub.
    if (spec.markdown === undefined) {
      pages.set(spec.file, { file: spec.file, route: spec.route, anchors });
    }
  }
  const resolve = createResolver({
    pages,
    routes: routesOf(plans),
    exists: (path) => existsSync(join(root, path)),
    isDirectory: (path) => existsSync(join(root, path)) && statSync(join(root, path)).isDirectory(),
  });
  return { plans, resolve, readme, table };
}

/** The grouped package tables of the README, with links to pages of the site. */
function packagesPage({ readme, table, resolve, problems }) {
  const { start, end } = span(table.node);
  const edits = linkEdits({
    file: 'README.md',
    source: readme,
    root: table.node,
    resolve,
    problems,
  }).map((edit) => ({ ...edit, start: edit.start - start, end: edit.end - start }));
  return {
    path: 'reference/index.md',
    content: document({
      title: 'Packages',
      description: 'The npm packages and the Python distributions of trialkit.',
      editUrl: `${GITHUB_URL}/edit/${BRANCH}/README.md`,
      order: 0,
      generatedFrom: 'README.md',
      body: `Each package has a page, which is its README.\n\n${applyEdits(readme.slice(start, end), edits)}`,
    }),
  };
}

/**
 * Writes the pages of the site and the copy of the landing page, and removes the pages that no
 * source makes any more. It returns the paths of the pages. A link that cannot work (a target or a
 * heading that does not exist) makes it throw, and the message lists all of them.
 */
export function generate({ root = repoRoot, out = docsDir, landing = landingFile } = {}) {
  const { plans, resolve, readme, table } = planSite(root);
  const problems = [];
  const files = new Map();
  for (const plan of plans) {
    for (const file of renderPlan(plan, { resolve, problems })) files.set(file.path, file.content);
  }
  const hub = packagesPage({ readme, table, resolve, problems });
  files.set(hub.path, hub.content);
  const copy = readLanding(readme, (from, url) => {
    try {
      return resolve(from, url);
    } catch (error) {
      problems.push(`${from}: ${error.message}`);
      return url;
    }
  });
  if (problems.length > 0) {
    const list = problems.map((problem) => `  ${problem}`).join('\n');
    throw new Error(
      `The Markdown of the repository has links that the site cannot follow:\n${list}`,
    );
  }
  write(out, files);
  writeIfChanged(landing, `${JSON.stringify(copy, null, 2)}\n`);
  return [...files.keys()];
}

function writeIfChanged(file, content) {
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function write(out, files) {
  for (const [path, content] of files) writeIfChanged(join(out, path), content);
  for (const owned of generatedPaths) removeStale(out, owned, files);
}

/** Removes the files below `path` that are not in `files`, and the folders that this empties. */
function removeStale(out, path, files) {
  const target = join(out, path);
  if (!existsSync(target)) return;
  if (statSync(target).isFile()) {
    if (!files.has(path)) rmSync(target);
    return;
  }
  for (const name of readdirSync(target)) removeStale(out, posix.join(path, name), files);
  if (readdirSync(target).length === 0) rmSync(target, { recursive: true });
}
