import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createResolver, linkEdits, linkTarget } from '../scripts/links.mjs';
import { applyEdits, parse } from '../scripts/markdown.mjs';
import { BASE, GITHUB_URL, RETIRED_ADDRESSES, SITE_URL, siteUrl } from '../scripts/repo.mjs';

const files = new Set([
  'README.md',
  'docs/guide.md',
  'docs/design.md',
  'packages/core/README.md',
  'examples/minimal/openrouter.ts',
  'spec/README.md',
  'spec/errors.md',
  'spec/fixtures/errors.json',
  'spec/templates/README.md',
  'spec/templates/a.v1.json',
]);
const directories = new Set([
  '',
  'docs',
  'examples',
  'examples/minimal',
  'packages/core',
  'spec',
  'spec/fixtures',
  'spec/templates',
]);

const pages = new Map([
  ['README.md', { file: 'README.md', route: '', anchors: null }],
  [
    'docs/guide.md',
    {
      file: 'docs/guide.md',
      route: 'guide',
      anchors: new Map([
        ['errors-and-failures', { route: 'guide/errors-and-failures', hash: '' }],
        ['the-rule', { route: 'guide/errors-and-failures', hash: 'the-rule' }],
      ]),
    },
  ],
  ['docs/design.md', { file: 'docs/design.md', route: 'design', anchors: new Map() }],
  [
    'packages/core/README.md',
    {
      file: 'packages/core/README.md',
      route: 'reference/typescript/core',
      anchors: new Map([['errors', { route: 'reference/typescript/core', hash: 'errors' }]]),
    },
  ],
  ['spec/README.md', { file: 'spec/README.md', route: 'spec', anchors: new Map() }],
  [
    'spec/errors.md',
    {
      file: 'spec/errors.md',
      route: 'spec/errors',
      anchors: new Map([['the-rule', { route: 'spec/errors', hash: 'the-rule' }]]),
    },
  ],
  [
    'spec/templates/README.md',
    {
      file: 'spec/templates/README.md',
      route: 'spec/templates',
      anchors: new Map([['files', { route: 'spec/templates', hash: 'files' }]]),
    },
  ],
  // A folder with no README has an index page: its key is the path of the folder.
  ['examples', { file: 'examples', route: 'examples', anchors: new Map() }],
]);

const resolve = createResolver({
  pages,
  exists: (path) => files.has(path) || directories.has(path),
  isDirectory: (path) => directories.has(path),
});

// The pages of the site, with the ids of their headings: `comparison` has no repository file.
const routes = new Map([
  ['', null],
  ['guide/errors-and-failures', new Set(['the-rule'])],
  ['comparison', new Set(['notes'])],
]);
const resolveWithRoutes = createResolver({
  pages,
  routes,
  exists: (path) => files.has(path) || directories.has(path),
  isDirectory: (path) => directories.has(path),
});
const publicUrl = `${SITE_URL}${BASE}`;

test('a link to a source with a page goes to that page', () => {
  assert.equal(resolve('docs/guide.md', 'design.md'), siteUrl('design'));
  assert.equal(resolve('docs/guide.md', '../docs/design.md'), siteUrl('design'));
  assert.equal(resolve('CONTRIBUTING.md', 'docs/guide.md'), siteUrl('guide'));
});

test('a link to a heading goes to the page and the id that the heading has on the site', () => {
  assert.equal(
    resolve('docs/design.md', 'guide.md#errors-and-failures'),
    siteUrl('guide/errors-and-failures'),
  );
  assert.equal(
    resolve('docs/design.md', 'guide.md#the-rule'),
    siteUrl('guide/errors-and-failures', 'the-rule'),
  );
  assert.equal(
    resolve('docs/design.md', 'guide.md#The-Rule'),
    siteUrl('guide/errors-and-failures', 'the-rule'),
  );
});

test('a link to a heading of the same file uses the page of that file', () => {
  assert.equal(
    resolve('docs/guide.md', '#the-rule'),
    siteUrl('guide/errors-and-failures', 'the-rule'),
  );
  assert.equal(
    resolve('packages/core/README.md', '#errors'),
    siteUrl('reference/typescript/core', 'errors'),
  );
});

test('a link to another file of the repository goes to GitHub', () => {
  assert.equal(
    resolve('docs/guide.md', '../examples/minimal/openrouter.ts'),
    `${GITHUB_URL}/blob/main/examples/minimal/openrouter.ts`,
  );
  assert.equal(
    resolve('docs/guide.md', '../examples/minimal/openrouter.ts#L10'),
    `${GITHUB_URL}/blob/main/examples/minimal/openrouter.ts#L10`,
  );
});

test('a link to a folder goes to the page of its README, or else to GitHub', () => {
  assert.equal(resolve('docs/guide.md', '../packages/core'), siteUrl('reference/typescript/core'));
  assert.equal(resolve('docs/guide.md', '../packages/core/'), siteUrl('reference/typescript/core'));
  assert.equal(
    resolve('docs/guide.md', '../examples/minimal'),
    `${GITHUB_URL}/tree/main/examples/minimal`,
  );
});

test('a link to a contract goes to its page and heading, and other files of the spec go to GitHub', () => {
  assert.equal(resolve('docs/guide.md', '../spec/errors.md'), siteUrl('spec/errors'));
  assert.equal(
    resolve('docs/guide.md', '../spec/errors.md#the-rule'),
    siteUrl('spec/errors', 'the-rule'),
  );
  assert.equal(resolve('spec/errors.md', 'README.md'), siteUrl('spec'));
  assert.equal(resolve('docs/guide.md', '../spec'), siteUrl('spec'));
  assert.equal(
    resolve('packages/core/README.md', `${GITHUB_URL}/blob/main/spec/errors.md#the-rule`),
    siteUrl('spec/errors', 'the-rule'),
  );
  assert.throws(
    () => resolve('docs/guide.md', '../spec/errors.md#missing'),
    /spec\/errors\.md has no heading "#missing"/,
  );
  assert.equal(
    resolve('spec/errors.md', 'fixtures/errors.json'),
    `${GITHUB_URL}/blob/main/spec/fixtures/errors.json`,
  );
  assert.equal(resolve('spec/errors.md', 'fixtures'), `${GITHUB_URL}/tree/main/spec/fixtures`);
});

test('the README of a folder of the spec is a contract: its page, its headings and its folder; its files stay on GitHub', () => {
  const page = siteUrl('spec/templates');
  assert.equal(resolve('docs/guide.md', '../spec/templates/README.md'), page);
  assert.equal(resolve('docs/guide.md', '../spec/templates/'), page);
  assert.equal(resolve('spec/errors.md', 'templates'), page);
  assert.equal(
    resolve('spec/errors.md', 'templates/README.md#files'),
    siteUrl('spec/templates', 'files'),
  );
  assert.equal(
    resolve('packages/core/README.md', `${GITHUB_URL}/tree/main/spec/templates#files`),
    siteUrl('spec/templates', 'files'),
  );
  assert.throws(
    () => resolve('docs/guide.md', '../spec/templates/README.md#missing'),
    /spec\/templates\/README\.md has no heading "#missing"/,
  );
  // The links of the README start in its folder.
  assert.equal(
    resolve('spec/templates/README.md', '../errors.md#the-rule'),
    siteUrl('spec/errors', 'the-rule'),
  );
  assert.equal(resolve('spec/templates/README.md', '#files'), siteUrl('spec/templates', 'files'));
  assert.equal(
    resolve('spec/templates/README.md', 'a.v1.json'),
    `${GITHUB_URL}/blob/main/spec/templates/a.v1.json`,
  );
});

test('a folder that has an index page and no README goes to the index page', () => {
  assert.equal(resolve('README.md', 'examples'), siteUrl('examples'));
  assert.equal(resolve('docs/guide.md', '../examples/'), siteUrl('examples'));
  assert.throws(
    () => resolve('README.md', 'examples#missing'),
    /examples has no heading "#missing"/,
  );
});

test('the README is the home page, and its sections are on GitHub', () => {
  assert.equal(resolve('CONTRIBUTING.md', 'README.md'), siteUrl(''));
  assert.equal(
    resolve('CONTRIBUTING.md', 'README.md#python'),
    `${GITHUB_URL}/blob/main/README.md#python`,
  );
  assert.equal(resolve('README.md', '#python'), `${GITHUB_URL}/blob/main/README.md#python`);
});

test('a README heading that has a page stays on the site', () => {
  const readme = new Map(pages);
  readme.set('README.md', {
    file: 'README.md',
    route: '',
    anchors: new Map([
      ['requirements-and-install', { route: 'requirements-and-install', hash: '' }],
      ['python', { github: true }],
    ]),
  });
  const local = createResolver({
    pages: readme,
    exists: (path) => files.has(path) || directories.has(path),
    isDirectory: (path) => directories.has(path),
  });
  assert.equal(
    local('docs/guide.md', '../README.md#requirements-and-install'),
    siteUrl('requirements-and-install'),
  );
  assert.equal(local('README.md', '#python'), `${GITHUB_URL}/blob/main/README.md#python`);
  assert.throws(() => local('README.md', '#missing'), /has no heading "#missing"/);
});

test('an address of this repository on GitHub becomes a link of the site when it has a page', () => {
  assert.equal(
    resolve('packages/core/README.md', `${GITHUB_URL}/blob/main/docs/design.md`),
    siteUrl('design'),
  );
  assert.equal(
    resolve('packages/core/README.md', `${GITHUB_URL}/blob/main/docs/guide.md#the-rule`),
    siteUrl('guide/errors-and-failures', 'the-rule'),
  );
  const elsewhere = `${GITHUB_URL}/blob/main/examples/minimal/openrouter.ts`;
  assert.equal(resolve('packages/core/README.md', elsewhere), elsewhere);
  assert.equal(resolve('docs/guide.md', 'https://example.com/a.md'), 'https://example.com/a.md');
  assert.equal(resolve('docs/guide.md', 'mailto:a@example.com'), 'mailto:a@example.com');
});

test('a public address of the site becomes a link of the site when the page and the heading exist', () => {
  const from = 'README.md';
  assert.equal(resolveWithRoutes(from, `${publicUrl}/comparison/`), siteUrl('comparison'));
  assert.equal(
    resolveWithRoutes(from, `${publicUrl}/comparison/#notes`),
    siteUrl('comparison', 'notes'),
  );
  assert.equal(
    resolveWithRoutes(from, `${publicUrl}/guide/errors-and-failures/#the-rule`),
    siteUrl('guide/errors-and-failures', 'the-rule'),
  );
  // The home page is a page of its own: its ids are not known, so any heading passes.
  assert.equal(resolveWithRoutes(from, `${publicUrl}/`), siteUrl(''));
  assert.equal(resolveWithRoutes(from, `${publicUrl}/#why`), siteUrl('', 'why'));
  // An address of another origin stays as it is.
  const other = 'https://example.com/trialkit/comparison/';
  assert.equal(resolveWithRoutes(from, other), other);
});

test('a public address that names no page, or no heading of a page, throws', () => {
  assert.throws(
    () => resolveWithRoutes('README.md', `${publicUrl}/comparison/missing/`),
    /\/comparison\/missing\/ is not a page of the site/,
  );
  assert.throws(
    () => resolveWithRoutes('README.md', `${publicUrl}/comparison/#missing`),
    /\/comparison\/#missing has no heading "#missing"/,
  );
  // A resolver that knows no routes knows no page.
  assert.throws(
    () => resolve('README.md', `${publicUrl}/comparison/`),
    /is not a page of the site/,
  );
});

test('a link to an address that the site left fails, and the message gives the address of the site', () => {
  const [old] = RETIRED_ADDRESSES;
  for (const url of [old, `${old}/`, `${old}/comparison/#notes`, `${old}#top`]) {
    assert.throws(
      () => resolve('README.md', url),
      (error) => {
        assert.match(error.message, /is an old address of the site/);
        assert.ok(error.message.endsWith(`which is at ${publicUrl}/`), error.message);
        return true;
      },
      url,
    );
  }
  // An address that only begins like the old one is another address.
  const other = `${old}-docs/comparison/`;
  assert.equal(resolve('README.md', other), other);
});

test('linkTarget gives the repository path of a link in any valid form, or null', () => {
  const from = 'spec/README.md';
  for (const url of [
    'values.md',
    './values.md',
    'values.md#a',
    'x/../values.md',
    '../spec/values.md#a',
  ]) {
    assert.equal(linkTarget(from, url), 'spec/values.md', url);
  }
  assert.equal(linkTarget(from, 'values%2Emd'), 'spec/values.md');
  assert.equal(linkTarget(from, 'templates/'), 'spec/templates/');
  assert.equal(linkTarget(from, '../docs/guide.md'), 'docs/guide.md');
  assert.equal(linkTarget(from, '../../outside.md'), '../outside.md');
  for (const url of ['#a-part', 'https://example.com/values.md', 'mailto:a@example.com']) {
    assert.equal(linkTarget(from, url), null, url);
  }
});

test('a link that cannot work throws, and the message names the problem', () => {
  assert.throws(() => resolve('docs/guide.md', 'missing.md'), /missing\.md does not exist/);
  assert.throws(
    () => resolve('docs/guide.md', 'design.md#no-such'),
    /docs\/design\.md has no heading "#no-such"/,
  );
  assert.throws(
    () => resolve('docs/guide.md', '#no-such'),
    /docs\/guide\.md has no heading "#no-such"/,
  );
  assert.throws(() => resolve('docs/guide.md', '../../outside.md'), /outside the repository/);
});

test('linkEdits changes the address of a link and nothing else', () => {
  const source = [
    '# Title',
    '',
    'See [the design](design.md#a), [the code](../examples/minimal/openrouter.ts "the code"), <https://example.com/a.md>',
    'and `[no link](missing.md)`.',
    '',
    '| Column | Other |',
    '| ------ | ----- |',
    '| [one](design.md) | [two](<design.md>) |',
    '',
    '[ref]: design.md "Design"',
    '',
    '```ts',
    'const x = [1](2);',
    '```',
    '',
  ].join('\n');
  const problems = [];
  const edits = linkEdits({
    file: 'docs/guide.md',
    source,
    root: parse(source),
    resolve: (from, url) => (url.startsWith('http') ? url : resolve(from, url.replace('#a', ''))),
    problems,
  });
  assert.deepEqual(problems, []);
  const design = siteUrl('design');
  assert.equal(
    applyEdits(source, edits),
    source
      .replace('(design.md#a)', `(${design})`)
      .replace(
        '../examples/minimal/openrouter.ts',
        `${GITHUB_URL}/blob/main/examples/minimal/openrouter.ts`,
      )
      .replace('[one](design.md)', `[one](${design})`)
      .replace('<design.md>', `<${design}>`)
      .replace('[ref]: design.md', `[ref]: ${design}`),
  );
});

test('linkEdits collects each problem with its file and line', () => {
  const source = '# Title\n\nA [bad](missing.md) link,\nand a ![picture](picture.png).\n';
  const problems = [];
  linkEdits({ file: 'docs/guide.md', source, root: parse(source), resolve, problems });
  assert.deepEqual(problems, [
    'docs/guide.md:3: missing.md does not exist (docs/missing.md)',
    'docs/guide.md:4: relative image picture.png is not supported',
  ]);
});

test('linkEdits names a page made from data by its label, and resolves its links from its file', () => {
  const source = '# Title\n\nA [bad](missing.md) link and a [good](design.md).\n';
  const problems = [];
  const edits = linkEdits({
    file: 'docs/comparison.json',
    label: 'docs/comparison.json (the page comparison)',
    source,
    root: parse(source),
    resolve,
    problems,
  });
  assert.deepEqual(problems, [
    'docs/comparison.json (the page comparison):3: missing.md does not exist (docs/missing.md)',
  ]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].text, siteUrl('design'));
});
