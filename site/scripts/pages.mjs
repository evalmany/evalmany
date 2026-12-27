// Turns one Markdown source of the repository into pages of the site. Most sources are one page.
// A long source (the guide, the design) is cut at its `##` headings, one page for each, so a page
// stays short and the sidebar shows the parts. The text of the source is kept as it is, except for
// the heading that becomes the page title, the depth of the headings in a cut page, the address of
// each link, and the box and the frame of each report block (see `report-pages.mjs`). The body of
// the Markdown copy of a page (see `llms.mjs`) is the same text without the boxes and the frames.
import GithubSlugger from 'github-slugger';
import { linkEdits } from './links.mjs';
import { applyEdits, describe, parse, span, toText, walk } from './markdown.mjs';
import { BASE, BRANCH, copyPath, GITHUB_URL, siteUrl } from './repo.mjs';
import { blockEdits } from './report-pages.mjs';

/**
 * Plans the pages of a source, without rewriting its links yet: the links need the plans of all
 * sources first (a link in the guide can point to a heading of the design).
 *
 * `spec` is `{ file, route, split?, label?, order?, where?, private? }`: the repository path of
 * the source, the route of its page (of its first page, when `split` cuts it), how the sidebar
 * shows the page, `where`, which names the source in a message when it is not `file` (the pages
 * that are made from data have lines that are not those of their file), and `private` for a
 * package that is not published.
 */
export function planSource(spec, source) {
  const { file } = spec;
  const tree = parse(source);
  const [title] = tree.children;
  if (title?.type !== 'heading' || title.depth !== 1) {
    throw new Error(`${file}: the first line must be a "# Title" heading`);
  }
  const headings = [...walk(tree)].filter((node) => node.type === 'heading');
  if (headings.some((heading) => heading !== title && heading.depth === 1)) {
    throw new Error(`${file}: has more than one "# " heading`);
  }
  const cuts = spec.split
    ? tree.children.filter((node) => node.type === 'heading' && node.depth === 2)
    : [];
  const routes = new GithubSlugger();
  const pages = [
    { route: spec.route, from: 0, titleNode: title, start: span(title).end, shift: 0 },
    ...cuts.map((heading) => ({
      route: `${spec.route}/${routes.slug(toText(heading))}`,
      from: span(heading).start,
      titleNode: heading,
      start: span(heading).end,
      shift: 1,
    })),
  ];
  for (const [i, page] of pages.entries()) {
    page.end = pages[i + 1]?.from ?? source.length;
    page.title = toText(page.titleNode);
  }
  return { spec, source, tree, headings, pages, anchors: anchorsOf(headings, pages) };
}

/**
 * Maps the id of each heading in the source (the id that GitHub gives it) to its route and its id on
 * the site. The two differ when the source is cut, because the ids of a page count only the headings
 * of that page.
 */
function anchorsOf(headings, pages) {
  const source = new GithubSlugger();
  const sluggers = new Map(pages.map((page) => [page, new GithubSlugger()]));
  const anchors = new Map();
  for (const heading of headings) {
    const text = toText(heading);
    const page = pages.findLast((candidate) => candidate.from <= span(heading).start);
    const hash = page.titleNode === heading ? '' : sluggers.get(page).slug(text);
    anchors.set(source.slug(text), { route: page.route, hash });
  }
  return anchors;
}

/** The pages of a plan (see `sitePage`), with the links rewritten and the report blocks made up. */
export function renderPlan(plan, { resolve, problems }) {
  const { spec, source, tree, headings, pages } = plan;
  const links = linkEdits({
    file: spec.file,
    label: spec.where,
    source,
    root: tree,
    resolve,
    problems,
  });
  const frames = blockEdits(source, spec.file);
  const rendered = [];
  for (const [index, page] of pages.entries()) {
    const rewrites = [...links, ...demotions(spec.file, source, headings, page)];
    const textOf = (edits) => {
      const local = edits
        .filter((edit) => edit.start >= page.start && edit.end <= page.end)
        .map((edit) => ({ ...edit, start: edit.start - page.start, end: edit.end - page.start }));
      const text = applyEdits(source.slice(page.start, page.end), local).trim();
      return spec.split && index === 0 ? `${text}\n\n${sectionList(pages.slice(1))}` : text;
    };
    rendered.push(
      sitePage({
        route: page.route,
        path: spec.split && index === 0 ? `${page.route}/index.md` : `${page.route}.md`,
        title: page.title,
        description: descriptionOf(tree, page),
        editUrl: `${GITHUB_URL}/edit/${BRANCH}/${spec.file}`,
        order: spec.split ? index : spec.order,
        rank: spec.order,
        label: index === 0 ? spec.label : undefined,
        generatedFrom: spec.file,
        private: spec.private,
        body: textOf([...rewrites, ...frames]),
        markdown: textOf(rewrites),
      }),
    );
  }
  return rendered;
}

/** A page that comes from a `##` section shows its headings one level higher. */
function demotions(file, source, headings, page) {
  const edits = [];
  for (const heading of headings) {
    const { start, end } = span(heading);
    if (page.shift === 0 || heading === page.titleNode || start < page.start || end > page.end) {
      continue;
    }
    const marks = '#'.repeat(heading.depth);
    const line = heading.position.start.line;
    if (!source.startsWith(marks, start)) throw new Error(`${file}:${line}: use "#" marks`);
    if (heading.depth - page.shift < 2) throw new Error(`${file}:${line}: unexpected "##" heading`);
    edits.push({ start, end: start + marks.length, text: '#'.repeat(heading.depth - page.shift) });
  }
  return edits;
}

function sectionList(pages) {
  const items = pages.map((page) => `- [${page.title}](${siteUrl(page.route)})`);
  return `## Sections\n\n${items.join('\n')}`;
}

/** The first sentences of the first paragraph of a page, as its description. */
export function descriptionOf(tree, page) {
  const paragraph = tree.children.find(
    (node) =>
      node.type === 'paragraph' && span(node).start >= page.start && span(node).end <= page.end,
  );
  return paragraph ? describe(paragraph) : '';
}

/**
 * One page of the site. `content` is the text of its file at `path` in the docs collection: the
 * frontmatter that Starlight reads, a note, and `body`. The frontmatter also links the Markdown
 * copy of the page and `llms.txt`. `editUrl` is the address of the edit link, or `false` for a page
 * that has no one source to edit. The other fields are what `llms.mjs` needs: `markdown` is the
 * body of the copy, `order` places the page among the pages of its source, and `rank` places its
 * source among the sources of its folder.
 */
export function sitePage({
  route,
  path = `${route}.md`,
  title,
  description,
  editUrl,
  order = 0,
  rank = 0,
  label,
  generatedFrom,
  body,
  markdown = body,
  private: unpublished = false,
}) {
  const link = (attrs) => ({ tag: 'link', attrs });
  const head = [
    link({ rel: 'alternate', type: 'text/markdown', href: `${BASE}/${copyPath(route)}` }),
    link({ rel: 'describedby', href: `${BASE}/llms.txt` }),
  ];
  const fields = [
    `title: ${JSON.stringify(title)}`,
    ...(description ? [`description: ${JSON.stringify(description)}`] : []),
    `editUrl: ${JSON.stringify(editUrl)}`,
    `head: ${JSON.stringify(head)}`,
    'sidebar:',
    `  order: ${order}`,
    ...(label ? [`  label: ${JSON.stringify(label)}`] : []),
  ];
  const note = `<!-- Generated from ${generatedFrom} by site/scripts. Change that file: the next build overwrites this one. -->`;
  const content = `---\n${fields.join('\n')}\n---\n\n${note}\n\n${body}\n`;
  return {
    path,
    content,
    route,
    title,
    description,
    label,
    order,
    rank,
    markdown,
    private: unpublished,
  };
}
