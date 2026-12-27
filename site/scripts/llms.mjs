// The Markdown edition of the site, for coding agents (https://llmstxt.org/): a Markdown copy of
// each docs page at `<route>/index.md`, an index of the copies at `llms.txt`, and one bundle of
// copies for each language. All come from the pages that `generate.mjs` makes, so no text has a
// second source.
import GithubSlugger from 'github-slugger';
import { summaryOf } from './landing.mjs';
import { linkEdits } from './links.mjs';
import { applyEdits, describe, parse, span, toText, walk } from './markdown.mjs';
import { sidebarOf } from './navigation.mjs';
import { BASE, copyPath, SITE_URL } from './repo.mjs';

const address = (path) => `${SITE_URL}${BASE}/${path}`;

const BUNDLES = [
  {
    file: 'llms-typescript.txt',
    language: 'TypeScript',
    code: /^(?:ts|typescript|js)$/,
    named: /\b(?:typescript|vitest|jest|node:test)\b/i,
  },
  {
    file: 'llms-python.txt',
    language: 'Python',
    code: /^(?:py|python)$/,
    named: /\b(?:python|pytest)\b/i,
  },
];

/** The files of the edition at the root of the site, besides the copies of the pages. */
export const LLMS_FILES = ['llms.txt', ...BUNDLES.map(({ file }) => file)];

/** An HTML node that holds nothing but comments, such as the markers of a report block. */
const COMMENTS = /^(?:\s*<!--[\s\S]*?-->)+\s*$/;

/** The id of each heading of a page on the site, mapped to its id in the copy, which has the title. */
function copyIds({ title, markdown }) {
  const site = new GithubSlugger();
  const copy = new GithubSlugger();
  copy.slug(title);
  const headings = [...walk(parse(markdown))].filter((node) => node.type === 'heading');
  return new Map(headings.map(toText).map((text) => [site.slug(text), copy.slug(text)]));
}

/**
 * The Markdown copy of a page: its title and its text, with links that work from any file. `ids`
 * holds the `copyIds` of each page by its route.
 */
function copyOf(page, ids) {
  const source = page.markdown;
  const tree = parse(source);
  // A link of the site goes to the copy of its page. A link to anything else of the site (the home
  // page, a report) goes to its public address.
  const resolve = (_file, url) => {
    if (!url.startsWith(`${BASE}/`)) return url;
    const [path, hash] = url.slice(BASE.length + 1).split('#');
    const route = path.replace(/\/$/, '');
    const headings = ids.get(route);
    if (!headings) return address(url.slice(BASE.length + 1));
    return address(
      hash ? `${copyPath(route)}#${headings.get(hash) ?? hash}` : `${copyPath(route)}`,
    );
  };
  const edits = linkEdits({ file: page.route, source, root: tree, resolve, problems: [] });
  for (const node of walk(tree)) {
    if (node.type !== 'html' || !COMMENTS.test(node.value)) continue;
    let { start, end } = span(node);
    while (source[end] === '\n') end += 1;
    edits.push({ start, end, text: '' });
  }
  return `# ${page.title}\n\n${applyEdits(source, edits).trim()}\n`;
}

/** The pages of the folder `directory`: by source, then by their place in the source. */
function below(pages, directory) {
  return pages
    .filter(({ route }) => route === directory || route.startsWith(`${directory}/`))
    .sort((a, b) => a.rank - b.rank || a.order - b.order);
}

/**
 * The pages of the sidebar folder `directory`, each with its name there. A page of a folder below
 * it is named after the page of that folder, too: `Judge: API`.
 */
function folderEntries(pages, directory) {
  return below(pages, directory).map((page) => {
    const [folder, part] = page.route.slice(directory.length + 1).split('/');
    const parent = part && pages.find((other) => other.route === `${directory}/${folder}`);
    return { page, name: parent ? `${parent.title}: ${page.title}` : undefined };
  });
}

/** The pages of the sidebar `items`, in order, each as `[section, { page, name }]`. */
function* sidebarEntries(items, pages, section) {
  for (const item of items) {
    if (item.items) {
      const nested = section ? `${section}: ${item.label}` : item.label;
      yield* sidebarEntries(item.items, pages, nested);
    } else if (item.slug !== undefined) {
      const page = pages.find(({ route }) => route === item.slug);
      yield [section ?? item.label, { page, name: item.label }];
    } else if (item.autogenerate) {
      for (const entry of folderEntries(pages, item.autogenerate.directory)) yield [section, entry];
    }
  }
}

/**
 * The pages that the index lists, as a map from a section to `[{ page, name }]`. The sections are
 * the groups of the sidebar, in its order, and a group in a group is `Group: Subgroup`. A page is
 * listed at its first place in the sidebar. A page that no group holds is in "Other pages".
 */
function sectionsOf(pages, sidebar) {
  const others = pages.map((page) => ['Other pages', { page }]);
  const sections = new Map();
  const listed = new Set();
  for (const [section, { page, name }] of [...sidebarEntries(sidebar, pages), ...others]) {
    // The sidebar can name a page that this repository does not have.
    if (!page || listed.has(page.route)) continue;
    listed.add(page.route);
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section).push({ page, name: name ?? page.label ?? page.title });
  }
  return sections;
}

/**
 * What the page is about: its description, or else the first of its paragraphs that is a sentence.
 * A label such as `Goals` says nothing about when to read the page.
 */
function noteOf({ route, description, markdown }) {
  const paragraphs = [...walk(parse(markdown))]
    .filter((node) => node.type === 'paragraph')
    .map((node) => toText(node).replace(/:\s*$/, '.'));
  const sentence = [description, ...paragraphs].find((text) => /[.?!…]$/.test(text));
  const note = describe({ value: sentence ?? '' }, 140);
  if (!note) {
    throw new Error(
      `llms.txt: the page ${route} has no sentence for its note: start it with a paragraph`,
    );
  }
  return note;
}

/** The install and run commands of each runner, from the table of the README. */
function runnersOf(readme) {
  const nodes = parse(readme).children;
  const at = nodes.findIndex(
    (node) => node.type === 'heading' && toText(node) === 'Requirements and install',
  );
  const table = at === -1 ? undefined : nodes.slice(at).find((node) => node.type === 'table');
  const [header = [], ...rows] = table?.children.map((row) => row.children.map(toText)) ?? [];
  const columns = ['Runner', 'Install', 'Run'].map((name) => {
    if (header.includes(name)) return header.indexOf(name);
    throw new Error(
      `README.md: llms.txt needs a "${name}" column in the table of "## Requirements and install"`,
    );
  });
  return rows.map((row) => {
    const [runner, install, run] = columns.map((column) => row[column]);
    return `- ${runner}: \`${install}\`, then \`${run}\``;
  });
}

/**
 * The language that a guide page is about, or `undefined` for a page that both bundles hold. A page
 * is about one language when its title is that language, or when it has code in that language and
 * never names the other one.
 */
function languageOf({ title, markdown }) {
  const nodes = [...walk(parse(markdown))];
  const text = nodes.map((node) => node.value ?? '').join(' ');
  return BUNDLES.find(
    ({ language, code }) =>
      title === language ||
      (nodes.some((node) => node.type === 'code' && code.test(node.lang ?? '')) &&
        !BUNDLES.some((other) => other.language !== language && other.named.test(text))),
  )?.language;
}

/** The pages of a bundle: of the README, of the guide, and the package reference. */
function bundlePages(pages, sectionRoutes, language) {
  return [
    ...sectionRoutes.map((route) => pages.find((page) => page.route === route)),
    ...below(pages, 'guide').filter((page) => (languageOf(page) ?? language) === language),
    ...below(pages, `reference/${language.toLowerCase()}`).filter((page) => !page.private),
  ];
}

function bundleOf(language, copies) {
  return [
    `# evalmany for ${language}\n`,
    `> The README sections, the guide and the ${language} package reference of evalmany. Some guide pages show code in one language only: the package reference has the ${language} API. The index of all pages, with the specs and the examples, is at ${address('llms.txt')}.\n`,
    ...copies,
  ].join('\n');
}

/** About how many tokens a text is: a quarter of its UTF-8 bytes. */
const thousands = (text) => Math.round(Buffer.byteLength(text) / 4000);

function indexOf({ readme, pages, sectionRoutes, sidebar, bundles }) {
  const { tagline, intro, status } = summaryOf(readme);
  const copy = (route) => address(copyPath(route));
  const install = sectionRoutes.includes('before-the-first-release')
    ? ` [Build the packages from a clone](${copy('before-the-first-release')}).`
    : '';
  const lines = [
    '# evalmany',
    '',
    `> ${tagline} ${intro}`,
    '',
    `- ${status}${install}`,
    '- Pick one language: TypeScript (Vitest, Jest or `node:test`) or Python (pytest). Both write the same JSON Lines results, and each has the `evalmany` CLI for reports, `init` and pull request gates.',
    ...runnersOf(readme),
    '- Each link below is a Markdown page. Read the pages that you need.',
    '',
    '## Bundles',
    '',
    'One file for one language: the README sections, the guide and the package reference. Fetch it only when you want most of the docs.',
    '',
    ...bundles.map(
      ({ file, language, text }) =>
        `- [${language}](${address(file)}): about ${thousands(text)},000 tokens`,
    ),
  ];
  for (const [section, entries] of sectionsOf(pages, sidebar)) {
    lines.push('', `## ${section}`, '');
    for (const { page, name } of entries) {
      lines.push(`- [${name}](${copy(page.route)}): ${noteOf(page)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The files of the edition, as a map from a path below the root of the site to its text. `pages`
 * are the pages that `generate` makes, and `sectionRoutes` are the routes of the pages that come
 * from a section of the README.
 */
export function llmsFiles({ root, readme, pages, sectionRoutes }) {
  const ids = new Map(pages.map((page) => [page.route, copyIds(page)]));
  const copies = new Map(pages.map((page) => [page.route, copyOf(page, ids)]));
  const bundles = BUNDLES.map(({ file, language }) => ({
    file,
    language,
    text: bundleOf(
      language,
      bundlePages(pages, sectionRoutes, language).map((page) => copies.get(page.route)),
    ),
  }));
  const sidebar = sidebarOf(root);
  return new Map([
    ['llms.txt', indexOf({ readme, pages, sectionRoutes, sidebar, bundles })],
    ...bundles.map(({ file, text }) => [file, text]),
    ...[...copies].map(([route, text]) => [copyPath(route), text]),
  ]);
}
