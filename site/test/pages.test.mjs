import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createResolver } from '../scripts/links.mjs';
import { describe, parse } from '../scripts/markdown.mjs';
import { planSource, renderPlan } from '../scripts/pages.mjs';
import { GITHUB_URL, siteUrl } from '../scripts/repo.mjs';

const source = `# The title

The first paragraph. It has two sentences: this is the second.

## First section

Text with [a link](#second-section) and [one to a heading](#deep).

### Detail

#### Deep

## Second section

\`\`\`sh
# not a heading
## nor this
\`\`\`

### Detail
`;

/** Plans one source and renders its pages, with the links of that source only. */
function pagesOf(spec, text) {
  const plan = planSource(spec, text);
  const resolve = createResolver({
    pages: new Map([[spec.file, { file: spec.file, route: spec.route, anchors: plan.anchors }]]),
    exists: () => true,
    isDirectory: () => false,
  });
  const problems = [];
  const files = renderPlan(plan, { resolve, problems });
  assert.deepEqual(problems, []);
  return { plan, files: Object.fromEntries(files.map((file) => [file.path, file.content])) };
}

const cut = { file: 'docs/long.md', route: 'long', split: true, label: 'Overview' };

test('a long source is cut at its "##" headings, one page for each', () => {
  const { plan, files } = pagesOf(cut, source);
  assert.deepEqual(
    plan.pages.map((page) => [page.route, page.title]),
    [
      ['long', 'The title'],
      ['long/first-section', 'First section'],
      ['long/second-section', 'Second section'],
    ],
  );
  assert.deepEqual(Object.keys(files), [
    'long/index.md',
    'long/first-section.md',
    'long/second-section.md',
  ]);
});

test('the first page keeps the text before the first section, and lists the sections', () => {
  const { files } = pagesOf(cut, source);
  const page = files['long/index.md'];
  assert.match(page, /^---\ntitle: "The title"\n/);
  assert.ok(
    page.includes(
      '\ndescription: "The first paragraph. It has two sentences: this is the second."\n',
    ),
  );
  assert.ok(page.includes(`\neditUrl: "${GITHUB_URL}/edit/main/docs/long.md"\n`));
  assert.match(page, /\nsidebar:\n {2}order: 0\n {2}label: "Overview"\n---\n/);
  assert.match(page, /<!-- Generated from docs\/long\.md /);
  assert.ok(
    page.includes(
      `\n## Sections\n\n- [First section](${siteUrl('long/first-section')})\n- [Second section](${siteUrl('long/second-section')})\n`,
    ),
  );
  assert.doesNotMatch(page, /^# /m);
});

test('a section becomes a page: its heading is the title, and its other headings rise one level', () => {
  const { files } = pagesOf(cut, source);
  const page = files['long/first-section.md'];
  assert.match(page, /^---\ntitle: "First section"\n/);
  assert.match(page, /\n {2}order: 1\n---\n/);
  assert.doesNotMatch(page, /^# |^## First section/m);
  assert.match(page, /\n## Detail\n\n### Deep\n/);
});

test('code is not read as headings', () => {
  const { files } = pagesOf(cut, source);
  assert.match(files['long/second-section.md'], /```sh\n# not a heading\n## nor this\n```/);
});

test('a link to a heading goes to the page that has it, with the id that it has there', () => {
  const { files } = pagesOf(cut, source);
  const page = files['long/first-section.md'];
  assert.ok(page.includes(`[a link](${siteUrl('long/second-section')})`));
  assert.ok(page.includes(`[one to a heading](${siteUrl('long/first-section', 'deep')})`));
});

test('an id counts the headings of its page, not of the source', () => {
  // GitHub names the second "Detail" `detail-1`. On its page it is the first one, so it is `detail`.
  const { plan } = pagesOf(cut, source);
  assert.deepEqual(plan.anchors.get('detail'), { route: 'long/first-section', hash: 'detail' });
  assert.deepEqual(plan.anchors.get('detail-1'), { route: 'long/second-section', hash: 'detail' });
  assert.deepEqual(plan.anchors.get('first-section'), { route: 'long/first-section', hash: '' });
  assert.deepEqual(plan.anchors.get('the-title'), { route: 'long', hash: '' });
});

test('a source that is not cut is one page, without its title heading', () => {
  const { files } = pagesOf({ file: 'docs/one.md', route: 'one', label: 'One' }, source);
  assert.deepEqual(Object.keys(files), ['one.md']);
  const page = files['one.md'];
  assert.match(page, /^---\ntitle: "The title"\n/);
  assert.doesNotMatch(page, /^# The title/m);
  assert.match(page, /\n## First section\n/);
  assert.doesNotMatch(page, /## Sections/);
});

test('a source needs one "#" heading, first', () => {
  const spec = { file: 'a.md', route: 'a' };
  assert.throws(() => planSource(spec, 'Text\n\n# Title\n'), /a\.md: the first line must be/);
  assert.throws(() => planSource(spec, '# One\n\n# Two\n'), /a\.md: has more than one/);
});

test('a "##" heading inside a section cannot rise a level', () => {
  const text = '# Title\n\n## Section\n\n> ## Quoted\n';
  assert.throws(
    () => pagesOf({ file: 'a.md', route: 'a', split: true }, text),
    /a\.md:5: unexpected "##" heading/,
  );
});

test('describe takes whole sentences, and stops before a sentence that leads to a list', () => {
  const paragraph = (text) => parse(text).children[0];
  assert.equal(
    describe(paragraph('The Vitest adapter. It runs tests, in two forms:')),
    'The Vitest adapter.',
  );
  assert.equal(
    describe(paragraph('Node.js 22 or later. A second one.')),
    'Node.js 22 or later. A second one.',
  );
  assert.equal(describe(paragraph('One. '.repeat(100)), 20), 'One. One. One. One.');
  assert.equal(describe(paragraph(`${'word '.repeat(100)}end`), 20), 'word word word…');
});
