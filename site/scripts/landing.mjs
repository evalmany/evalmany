// Reads the copy of the landing page from the top of the root README, so that the words live in one
// place. The README is the contract: this module finds each part by its shape and fails, with a
// message that says what is missing, when the README no longer has it. The shape:
//
//   # evalmany
//   **The tagline.**
//   The first paragraph.
//   > Pre-release: ...            (a block quote)
//   ```sh                          (the install command)
//   ```ts                          (the example; a first line `// file.ts` names the file)
//   A caption paragraph (optional), then ```sh (the example command), then ```text (its output)
//   ## Why evalmany                (a list of `**Title.** text`)
//   ## Start here                  (a list)
import { parse, toText } from './markdown.mjs';

const FILE = 'README.md';

const escapeHtml = (text) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

function fail(what) {
  return new Error(`${FILE}: the landing page needs ${what}. See site/scripts/landing.mjs.`);
}

/** The inline Markdown of a paragraph as HTML. `link` gives the address of a link on the site. */
function inlineHtml(children, link) {
  return children
    .map((node) => {
      switch (node.type) {
        case 'text':
          return escapeHtml(node.value);
        case 'inlineCode':
          return `<code>${escapeHtml(node.value)}</code>`;
        case 'strong':
          return `<strong>${inlineHtml(node.children, link)}</strong>`;
        case 'emphasis':
          return `<em>${inlineHtml(node.children, link)}</em>`;
        case 'link':
          return `<a href="${escapeHtml(link(node.url))}">${inlineHtml(node.children, link)}</a>`;
        default:
          throw new Error(`${FILE}: the landing page cannot show a "${node.type}" in its text`);
      }
    })
    .join('');
}

/** The index of the first node from `from` on that passes `test`. */
function indexFrom(nodes, from, test, what) {
  const at = nodes.findIndex((node, i) => i >= from && test(node));
  if (at === -1) throw fail(what);
  return at;
}

const isCode = (lang) => (node) => node.type === 'code' && node.lang === lang;

/** The items of the lists in the section that follows the `##` heading with this text. */
function itemsOf(nodes, name) {
  const at = indexFrom(
    nodes,
    0,
    (node) => node.type === 'heading' && node.depth === 2 && toText(node) === name,
    `a "## ${name}" section`,
  );
  const end = nodes.findIndex((node, i) => i > at && node.type === 'heading' && node.depth <= 2);
  return nodes
    .slice(at + 1, end === -1 ? undefined : end)
    .flatMap((node) => (node.type === 'list' ? node.children : []));
}

/** A first line such as `// classify.eval.test.ts` names the file: the page shows it as a title. */
function exampleOf(code) {
  const named = /^\/\/ (\S+\.\w+)\n/.exec(code);
  return named ? { title: named[1], code: code.slice(named[0].length) } : { title: '', code };
}

/** The tagline (a paragraph that is one bold text) and the paragraph after it. */
function headOf(nodes) {
  const at = indexFrom(nodes, 0, (n) => n.type === 'heading' && n.depth === 1, 'a "# " title');
  const [tagline, intro] = [nodes[at + 1], nodes[at + 2]];
  const [bold, ...others] = tagline?.type === 'paragraph' ? tagline.children : [];
  if (bold?.type !== 'strong' || others.length > 0) throw fail('a bold tagline after the title');
  if (intro?.type !== 'paragraph') throw fail('a paragraph after the tagline');
  return { tagline: toText(bold), intro, next: at + 3 };
}

/** The tagline of the README, for the description of the site. */
export function taglineOf(source) {
  return headOf(parse(source).children).tagline;
}

/**
 * What `llms.txt` says of the project, as plain text: the tagline, the paragraph after it, and the
 * first sentence of the pre-release note.
 */
export function summaryOf(source) {
  const nodes = parse(source).children;
  const head = headOf(nodes);
  const note = indexFrom(nodes, head.next, (n) => n.type === 'blockquote', 'a pre-release note');
  const [status] = toText(nodes[note])
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?]) /);
  return { tagline: head.tagline, intro: toText(head.intro).replace(/\s+/g, ' '), status };
}

/**
 * The parts of the landing page, from the text of the README. `resolve(from, url)` gives the
 * address that a link needs on the site (see `createResolver` in `links.mjs`).
 */
export function readLanding(source, resolve) {
  const nodes = parse(source).children;
  const html = (children) => inlineHtml(children, (url) => resolve(FILE, url));
  const head = headOf(nodes);
  const note = indexFrom(nodes, head.next, (n) => n.type === 'blockquote', 'a pre-release note');
  const example = indexFrom(nodes, note, isCode('ts'), 'a ```ts block with the example');
  const install = indexFrom(
    nodes.slice(0, example),
    note,
    isCode('sh'),
    'a ```sh block with the install command',
  );
  const output = indexFrom(nodes, example, isCode('text'), 'a ```text block with its output');
  const between = nodes.slice(example + 1, output);
  const [caption] = between;
  const run = between.find(isCode('sh'));
  if (!run) throw fail('a ```sh block with the example command');
  return {
    tagline: head.tagline,
    intro: html(head.intro.children),
    prerelease: html(nodes[note].children.flatMap((paragraph) => paragraph.children ?? [])),
    install: nodes[install].value,
    example: exampleOf(nodes[example].value),
    caption: caption?.type === 'paragraph' ? html(caption.children) : '',
    output: nodes[output].value,
    outputTitle: run.value,
    why: itemsOf(nodes, 'Why evalmany').map((item) => {
      const [lead, ...rest] = item.children[0]?.children ?? [];
      if (lead?.type !== 'strong') throw fail('a bold lead-in in each "Why evalmany" item');
      return { title: toText(lead).replace(/\.$/, ''), text: html(rest).trim() };
    }),
    start: itemsOf(nodes, 'Start here').map((item) => html(item.children[0].children)),
  };
}
