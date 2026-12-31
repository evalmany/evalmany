// Builds the pages of the site from the Markdown of the repository, so that the docs have one
// source. `generate` writes the pages to the docs collection of Starlight (`src/content/docs`) and
// the copy of the landing page to `src/generated/landing.json`. They are generated files that git
// ignores: change the source, never the copy. It also returns the Markdown edition of the site
// (`llms.txt`, a bundle for each language and a copy of each page, see `llms.mjs`), which the build
// writes into its output. The comparison pages have no Markdown file: they are made from the data
// (`docs/comparison.json`) by `scripts/comparison.mjs` at the root.
//
//   docs/guide.md, docs/design.md             ->  guide/, design/  (one page for each `##` section)
//   docs/migrating.md                         ->  migrating
//   docs/comparison.json                      ->  comparison, comparison/deepeval-checklist
//   CONTRIBUTING.md                           ->  contributing
//   spec/README.md, spec/*.md, spec/*/README.md -> spec, spec/<name>, spec/<folder> (Contracts)
//   examples/history/outcomes/README.md       ->  evidence/pr-outcomes
//   examples/metric-recipes/results/SUMMARY.md ->  evidence/calibration
//   packages/*/README.md                      ->  reference/typescript/<name>  (`judge` split by `##`)
//   python/*/README.md                        ->  reference/python/<name>  (`judge` split by `##`)
//   examples/*/README.md                      ->  examples/<name>, and examples (their index)
//   README.md, `## Packages`                  ->  reference (the package tables, with their lead-in)
//   README sections                           ->  requirements, reports, other tools
//   README.md, its top                        ->  the landing page (see `landing.mjs`)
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
import GithubSlugger from 'github-slugger';
import { renderComparisonPages } from '../../scripts/comparison.mjs';
import { contractRoute, readContracts } from './contracts.mjs';
import { readLanding } from './landing.mjs';
import { createResolver, linkEdits } from './links.mjs';
import { LLMS_FILES, llmsFiles } from './llms.mjs';
import { applyEdits, describe, parse, span, toText } from './markdown.mjs';
import { descriptionOf, planSource, renderPlan, sitePage } from './pages.mjs';
import { BRANCH, GITHUB_URL, siteUrl } from './repo.mjs';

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
  'evidence',
  'spec',
  'spec.md',
  'migrating.md',
  'contributing.md',
  'comparison.md',
  'comparison',
  'requirements-and-install.md',
  'before-the-first-release.md', // Remove the old generated page so it cannot shadow the redirect.
  'reports-and-ci.md',
  'use-something-else-when.md',
];

/** The `## Packages` section of the README, and the files that the links of its tables name. */
function packagesSection(readme) {
  const nodes = parse(readme).children;
  const at = nodes.findIndex(
    (node) => node.type === 'heading' && node.depth === 2 && toText(node) === 'Packages',
  );
  const following = nodes.slice(at + 1);
  const end = following.findIndex((node) => node.type === 'heading' && node.depth <= 2);
  const content = end === -1 ? following : following.slice(0, end);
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

const EXAMPLE_ORDER = [
  'minimal',
  'quickstart-pytest',
  'replay',
  'history',
  'blackbox',
  'agent',
  'support-triage',
  'compare-models',
  'config-from-db',
  'generate-cases',
  'metric-recipes',
  'redteam',
  'redteam-agent',
  'claims-decisions',
];

/** Package order follows the README tables; examples follow the learning path. */
function sourcesOf(root, rank = []) {
  const sources = [
    { file: 'docs/guide.md', route: 'guide', split: true, label: 'Overview' },
    { file: 'docs/design.md', route: 'design', split: true, label: 'Overview' },
    { file: 'docs/migrating.md', route: 'migrating', label: 'Migrating' },
    ...comparisonSources(root),
    { file: 'CONTRIBUTING.md', route: 'contributing', label: 'Contributing' },
    { file: 'spec/README.md', route: 'spec', label: 'Overview' },
    ...readContracts(root).flatMap(({ files }) =>
      files.map((file) => ({ file, route: contractRoute(file) })),
    ),
    {
      file: 'examples/history/outcomes/README.md',
      route: 'evidence/pr-outcomes',
      label: 'Full PR comments',
    },
    {
      file: 'examples/metric-recipes/results/SUMMARY.md',
      route: 'evidence/calibration',
      label: 'Calibration results',
    },
  ];
  for (const [dir, group, labelled] of [
    ['packages', 'reference/typescript', false],
    ['python', 'reference/python', false],
    ['examples', 'examples', true],
  ]) {
    sources.push(...folderSources(root, dir, group, labelled ? EXAMPLE_ORDER : rank, labelled));
  }
  return sources;
}

/** The sidebar label of an example: its title without the `Example: ` that its README starts with. */
function exampleLabel(readme) {
  const [title] = parse(readme).children;
  if (title?.type !== 'heading') return undefined;
  const text = toText(title).replace(/^Example: /, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The README of each subfolder of `dir`. Examples are ordered by name in `EXAMPLE_ORDER` and
 * labelled by their titles; packages by their file in `rank`. Unlisted ones follow in name order.
 * Order 0 is for the index page of the folder.
 */
function folderSources(root, dir, group, ordered, labelled) {
  const found = readdirSync(join(root, dir))
    .sort()
    .map((name) => ({ name, file: `${dir}/${name}/README.md` }))
    .filter(({ file }) => existsSync(join(root, file)));
  const unpublished = (name) => {
    const manifest = join(root, dir, name, 'package.json');
    return existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).private === true;
  };
  return found.map(({ name, file }, position) => {
    const listed = ordered.indexOf(labelled ? name : file);
    let label;
    if (labelled) {
      label = exampleLabel(readFileSync(join(root, file), 'utf8'));
    } else if (name === 'cli') {
      label = 'evalmany (CLI)';
    }
    return {
      file,
      route: `${group}/${name}`,
      split: dir !== 'examples' && name === 'judge',
      order: 1 + (listed === -1 ? ordered.length + position : listed),
      label,
      private: unpublished(name),
    };
  });
}

/** The repository files that the site reads. A change to one of them changes the site. */
export function sourceFiles(root = repoRoot) {
  return [...new Set(['README.md', ...sourcesOf(root).map((source) => source.file)])];
}

/**
 * The route of every page of the site, each with the ids of its headings, for the links that name a
 * page by its public address. The home page and the packages page (`reference`) have no known ids,
 * and the examples index (`examples`) has no heading.
 */
function routesOf(plans, sections = []) {
  const routes = new Map([
    ['', null],
    ['reference', null],
    ['examples', new Set()],
  ]);
  for (const { pages } of plans) {
    for (const { route } of pages) routes.set(route, new Set());
  }
  for (const { anchors } of plans) {
    for (const { route, hash } of anchors.values()) {
      if (hash) routes.get(route).add(hash);
    }
  }
  for (const section of sections) routes.set(section.slug, section.ids);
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
  const sections = readmeSections(readme);
  const pages = new Map([
    ['README.md', { file: 'README.md', route: '', anchors: readmeAnchors(readme, sections) }],
  ]);
  for (const { spec, anchors } of plans) {
    // A page that is made from data is not its data file: a link to the file goes to GitHub.
    if (spec.markdown === undefined) {
      pages.set(spec.file, { file: spec.file, route: spec.route, anchors });
    }
  }
  // The folder `examples/` has no README: a link to it goes to its index page.
  pages.set('examples', { file: 'examples', route: 'examples', anchors: new Map() });
  const resolve = createResolver({
    pages,
    routes: routesOf(plans, sections),
    files: new Set(LLMS_FILES),
    exists: (path) => existsSync(join(root, path)),
    isDirectory: (path) => existsSync(join(root, path)) && statSync(join(root, path)).isDirectory(),
  });
  return { plans, resolve, readme, table, sections };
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
  return sitePage({
    route: 'reference',
    path: 'reference/index.md',
    title: 'Packages',
    description: 'The npm packages and the Python distributions of evalmany.',
    editUrl: `${GITHUB_URL}/edit/${BRANCH}/README.md`,
    generatedFrom: 'README.md',
    body: `Each package has a page, which is its README.\n\n${applyEdits(readme.slice(start, end), edits)}`,
  });
}

/** Text as the content of a table cell: no mark in it means anything to Markdown. */
const cell = (text) => text.replace(/[\\`*_~[\]<>|]/g, '\\$&');

/** The index of the examples: each one with the start of its README and its folder. */
function examplesPage(plans) {
  const rows = plans
    .filter(({ spec }) => spec.route.startsWith('examples/'))
    .sort((a, b) => a.spec.order - b.spec.order)
    .map(({ spec, tree, pages }) => {
      const link = `[${cell(spec.label)}](${siteUrl(spec.route)})`;
      return `| ${link} | ${cell(descriptionOf(tree, pages[0]))} | \`${posix.dirname(spec.file)}\` |`;
    });
  return sitePage({
    route: 'examples',
    path: 'examples/index.md',
    title: 'Examples',
    description: 'The examples of evalmany: what each one shows, and its folder in the repository.',
    editUrl: false,
    label: 'Overview',
    generatedFrom: 'examples/*/README.md',
    body: [
      'Each example is a folder of the repository with a README, which is its page.',
      '',
      '| Example | What it shows | Folder |',
      '| --- | --- | --- |',
      ...rows,
    ].join('\n'),
  });
}

/**
 * Writes the pages of the site and the copy of the landing page, and removes the pages that no
 * source makes any more. It returns `{ paths, edition }`: the paths of the pages, and the files of
 * the Markdown edition. A link that cannot work (a target or a heading that does not exist) makes
 * it throw, and the message lists all of them.
 */
export function generate({ root = repoRoot, out = docsDir, landing = landingFile } = {}) {
  const { plans, resolve, readme, table, sections } = planSite(root);
  const problems = [];
  const pages = [
    ...plans.flatMap((plan) => renderPlan(plan, { resolve, problems })),
    packagesPage({ readme, table, resolve, problems }),
    examplesPage(plans),
    ...sections.map((section) => readmeSectionPage({ readme, section, resolve, problems })),
  ];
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
  const files = new Map(pages.map((page) => [page.path, page.content]));
  const sectionRoutes = sections.map((section) => section.slug);
  const edition = llmsFiles({ root, readme, pages, sectionRoutes });
  write(out, files);
  writeIfChanged(landing, `${JSON.stringify(copy, null, 2)}\n`);
  return { paths: [...files.keys()], edition };
}

/** README sections that are their own pages. The slug is the GitHub id of the heading. */
const README_PAGES = new Set([
  'requirements-and-install',
  'reports-and-ci',
  'use-something-else-when',
]);

/** README headings that already have a page, so a link to them stays on the site. */
const README_ALIASES = new Map([
  ['why-evalmany', { route: '', hash: 'why' }],
  ['start-here', { route: '', hash: 'start' }],
  ['packages', { route: 'reference', hash: '' }],
  ['typescript', { route: 'reference', hash: 'typescript' }],
  ['python', { route: 'reference', hash: 'python' }],
]);

function headingSlugs(readme) {
  const tree = parse(readme);
  const slugger = new GithubSlugger();
  const headings = tree.children
    .filter((node) => node.type === 'heading')
    .map((heading) => ({
      heading,
      slug: slugger.slug(toText(heading)),
      at: span(heading).start,
    }));
  return { tree, headings };
}

/** The `##` sections of the README that the site publishes, excluding the comparison block. */
function readmeSections(readme) {
  const { tree, headings } = headingSlugs(readme);
  const marker = readme.indexOf('<!-- comparison:start -->');
  const sections = [];
  for (const [index, item] of headings.entries()) {
    if (item.heading.depth !== 2 || !README_PAGES.has(item.slug)) continue;
    const start = span(item.heading).end;
    const next = headings.slice(index + 1).find((candidate) => candidate.heading.depth <= 2);
    let end = next ? next.at : readme.length;
    if (marker >= start && marker < end) end = marker;
    sections.push({
      slug: item.slug,
      title: toText(item.heading),
      start,
      end,
      ids: new Set(),
      tree,
    });
  }
  return sections;
}

function readmeAnchors(readme, sections) {
  const { headings } = headingSlugs(readme);
  const anchors = new Map();
  for (const item of headings) {
    const section = sections.find(
      (candidate) => item.at >= candidate.start && item.at < candidate.end,
    );
    if (item.heading.depth === 2 && README_PAGES.has(item.slug)) {
      anchors.set(item.slug, { route: item.slug, hash: '' });
    } else if (section && item.heading.depth > 2) {
      const hash = sectionHash(headings, section, item.slug);
      section.ids.add(hash);
      anchors.set(item.slug, { route: section.slug, hash });
    } else {
      anchors.set(item.slug, README_ALIASES.get(item.slug) ?? { github: true });
    }
  }
  return anchors;
}

/** The id of a heading on its section page. The page does not repeat the `##` title. */
function sectionHash(headings, section, slug) {
  const slugger = new GithubSlugger();
  let hash = '';
  for (const item of headings) {
    if (item.at < section.start || item.at >= section.end || item.heading.depth <= 2) continue;
    hash = slugger.slug(toText(item.heading));
    if (item.slug === slug) return hash;
  }
  return hash;
}

function readmeSectionPage({ readme, section, resolve, problems }) {
  const children = section.tree.children.filter((node) => {
    const range = span(node);
    return range.start >= section.start && range.end <= section.end;
  });
  const root = {
    type: 'root',
    children,
    position: children[0]?.position,
  };
  const edits = linkEdits({
    file: 'README.md',
    source: readme,
    root,
    resolve,
    problems,
  }).map((edit) => ({
    ...edit,
    start: edit.start - section.start,
    end: edit.end - section.start,
  }));
  const paragraph = children.find((node) => node.type === 'paragraph');
  return sitePage({
    route: section.slug,
    title: section.title,
    description: paragraph ? describe(paragraph) : '',
    editUrl: `${GITHUB_URL}/edit/${BRANCH}/README.md`,
    generatedFrom: 'README.md',
    body: applyEdits(readme.slice(section.start, section.end), edits).trim(),
  });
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
