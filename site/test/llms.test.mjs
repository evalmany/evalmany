// The Markdown edition of the site (`llms.txt`, the bundles and a copy of each page).
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import GithubSlugger from 'github-slugger';
import { REPORTS } from '../../scripts/reports.mjs';
import { generate } from '../scripts/generate.mjs';
import { publishEdition } from '../scripts/integration.mjs';
import { parse, toText, walk } from '../scripts/markdown.mjs';
import { BASE, SITE_URL } from '../scripts/repo.mjs';
import { smallRepository } from './small-repository.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SITE = `${SITE_URL}${BASE}/`;

const read = (folder, path) => readFileSync(join(folder, path), 'utf8');

function inTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-llms-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/**
 * Generates the site of the repository at `root`, and returns the pages (by their path in the docs
 * collection) and the files of the Markdown edition (by their path below the root of the site).
 */
function editionOf(root = REPO) {
  return inTempDir((dir) => {
    const out = join(dir, 'docs');
    const { paths, edition } = generate({ root, out, landing: join(dir, 'landing.json') });
    return { pages: new Map(paths.map((path) => [path, read(out, path)])), files: edition };
  });
}

/** The edition of the small repository with `added` files. */
function editionWith(added) {
  return inTempDir((dir) => {
    smallRepository(dir, 'https://example.com/a');
    for (const [name, text] of Object.entries(added)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return editionOf(dir).files;
  });
}

const here = editionOf();

/** The route of a page from its path in the docs collection. */
const routeOf = (path) => path.replace(/(?:\/index)?\.md$/, '');

const linksOf = (text) =>
  [...walk(parse(text))]
    .filter((node) => node.type === 'link' || node.type === 'definition')
    .map((node) => node.url);

function headingIds(text) {
  const slugger = new GithubSlugger();
  const headings = [...walk(parse(text))].filter((node) => node.type === 'heading');
  return new Set(headings.map((heading) => slugger.slug(toText(heading))));
}

test('every docs page has a Markdown copy, which its head links as text/markdown', () => {
  const { pages, files } = here;
  assert.ok(pages.size > 100);
  for (const [path, page] of pages) {
    const route = routeOf(path);
    const copy = files.get(`${route}/index.md`);
    assert.ok(copy, `${route} has a copy`);
    assert.match(copy, /^# .+\n\n/, route);
    const html = [...walk(parse(copy))].filter((node) => node.type === 'html');
    for (const { value } of html) assert.doesNotMatch(value, /<iframe|<div|<!--/, route);
    const head = JSON.parse(/^head: (.+)$/m.exec(page)[1]);
    assert.deepEqual(
      head.map(({ attrs }) => attrs),
      [
        { rel: 'alternate', type: 'text/markdown', href: `${BASE}/${route}/index.md` },
        { rel: 'describedby', href: `${BASE}/llms.txt` },
      ],
      route,
    );
  }
});

/** The code blocks, table rows and quotes of a Markdown text, as written but for link addresses. */
function kept(markdown) {
  return [...walk(parse(markdown))]
    .filter(({ type }) => ['code', 'tableRow', 'blockquote'].includes(type))
    .map(({ type, position }) => {
      const text = markdown.slice(position.start.offset, position.end.offset);
      return type === 'code' ? text : text.replace(/\]\([^)]*\)/g, ']()');
    });
}

test('the copies of a source keep its code blocks, table rows and quotes byte for byte', () => {
  const { pages, files } = here;
  const copies = new Map();
  for (const [path, page] of pages) {
    const [, source] = /<!-- Generated from (\S+) by/.exec(page);
    // The pages of README.md hold parts of it, and the other sources are data or folders.
    if (source === 'README.md' || !source.endsWith('.md') || source.includes('*')) continue;
    copies.set(source, [...(copies.get(source) ?? []), files.get(`${routeOf(path)}/index.md`)]);
  }
  for (const [source, texts] of copies) {
    const written = kept(read(REPO, source)).toSorted();
    assert.deepEqual(texts.flatMap(kept).toSorted(), written, source);
  }
  // The sources hold each kind that the rule is about: a command, a table, a quote and a report.
  assert.ok(copies.has('docs/guide.md') && copies.has('examples/support-triage/README.md'));
  assert.ok(kept(read(REPO, 'packages/studio/README.md')).some((block) => block.startsWith('>')));
  const triage = read(REPO, 'examples/support-triage/README.md');
  assert.ok(triage.includes('<!-- report:start'));
  assert.ok(kept(read(REPO, 'docs/guide.md')).some((block) => block.startsWith('```sh')));
  assert.ok(kept(triage).some((block) => block.startsWith('|')));
});

test('llms.txt lists each docs page once, with a note, under a section', () => {
  const { pages, files } = here;
  const index = files.get('llms.txt');
  assert.match(index, /^# evalmany\n\n> /);
  assert.match(index, /^- Early alpha:.*before 0\.1\.0\.$/m);
  assert.doesNotMatch(index, /before-the-first-release/);
  const listed = [];
  let section;
  for (const line of index.split('\n')) {
    if (line.startsWith('## ')) section = line;
    if (!section || section === '## Bundles' || !line.startsWith('- ')) continue;
    const entry = /^- \[[^\]]+\]\(([^)]+)\): \S/.exec(line);
    assert.ok(entry, `a link and a note: ${line}`);
    listed.push(entry[1]);
  }
  assert.deepEqual(
    listed.toSorted(),
    [...pages.keys()].map((path) => `${SITE}${routeOf(path)}/index.md`).toSorted(),
  );
  // The sections are the groups of the sidebar, and the specs have their own.
  assert.match(index, /\n## Guides: Scoring and judges\n/);
  assert.match(index, /\n## Contracts: Replay\n\n- \[[^\]]+\]\([^)]+\/spec\/replay\/index\.md\)/);
});

test('the note of a page that starts with a label is its first sentence', () => {
  const files = editionWith({
    'docs/guide.md': '# Guide\n\nA paragraph.\n\n## Aims\n\n**Goals**\n\n- A small core.\n',
  });
  assert.ok(files.get('llms.txt').includes(`](${SITE}guide/aims/index.md): A small core.\n`));
});

test('a page without a sentence for its note fails the build, with its name', () => {
  assert.throws(
    () =>
      editionWith({
        'docs/guide.md': '# Guide\n\nA paragraph.\n\n## Numbers\n\n| a |\n| - |\n| 1 |\n',
      }),
    /guide\/numbers/,
  );
});

test('a README table without a column that llms.txt needs fails the build, with its name', () => {
  const readme = inTempDir((dir) => {
    smallRepository(dir, 'https://example.com/a');
    return read(dir, 'README.md');
  });
  assert.throws(
    () => editionWith({ 'README.md': readme.replace('| Run |', '| Test command |') }),
    /README\.md: .*"Run" column/,
  );
});

test('every link of llms.txt, a bundle and a copy goes to a file that the site builds', () => {
  const { pages, files } = here;
  const html = new Set(['', ...[...pages.keys()].map((path) => `${routeOf(path)}/`)]);
  for (const [name, report] of Object.entries(REPORTS)) {
    if (report.command !== 'compare') html.add(`reports/${name}.html`);
  }
  const ids = new Map([...files].map(([path, text]) => [path, headingIds(text)]));
  /** Whether the site has the file of this address below its root, and the heading in a copy. */
  const builds = (address) => {
    const [path, hash] = address.split('#');
    if (!files.has(path)) return html.has(path);
    return !hash || ids.get(path).has(decodeURIComponent(hash));
  };
  const links = [...files].flatMap(([file, text]) => linksOf(text).map((url) => ({ file, url })));
  for (const { file, url } of links) {
    assert.match(url, /^(?:https?:|mailto:|#)/, `${file}: ${url} works from any file`);
  }
  const own = links.filter(({ url }) => url.startsWith(SITE));
  assert.ok(own.length > 500);
  for (const { file, url } of own) assert.ok(builds(url.slice(SITE.length)), `${file}: ${url}`);
});

test('a link to a section lands on it in the copy, also when the title has the same name', () => {
  const files = editionWith({
    'docs/guide.md':
      '# Guide\n\nA paragraph.\n\n## Setup\n\nSet it up.\n\n### Setup\n\nThe steps.\n\n## Use\n\nFollow [the steps](#setup-1) of [the setup](#setup).\n',
  });
  const use = files.get('guide/use/index.md');
  // In the copy, the title "# Setup" has the id `setup`, so the section "## Setup" has `setup-1`.
  assert.ok(use.includes(`[the steps](${SITE}guide/setup/index.md#setup-1)`), use);
  assert.ok(use.includes(`[the setup](${SITE}guide/setup/index.md)`), use);
});

test('a bundle holds the pages of its language and the shared pages, and says so', () => {
  const { files } = here;
  const unpublished = readdirSync(join(REPO, 'packages')).filter((name) => {
    const manifest = join(REPO, 'packages', name, 'package.json');
    return existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).private === true;
  });
  assert.ok(unpublished.includes('studio'));
  const sections = ['requirements-and-install', 'reports-and-ci', 'use-something-else-when'];
  /** The guide pages that each bundle leaves out, because they are about the other language. */
  const leftOut = {
    typescript: ['guide/python'],
    python: [
      'guide/level-2-a-component-eval',
      'guide/level-3-a-black-box-eval',
      'guide/time-limits',
    ],
  };
  const belongs = (language, route) => {
    const [area, group, name] = route.split('/');
    if (area === 'guide') return !leftOut[language].includes(route);
    if (sections.includes(route)) return true;
    if (area !== 'reference' || group !== language) return false;
    return !(language === 'typescript' && unpublished.includes(name));
  };
  const copies = [...files].filter(([path]) => path.endsWith('/index.md'));
  for (const language of ['typescript', 'python']) {
    const bundle = files.get(`llms-${language}.txt`);
    for (const [path, copy] of copies) {
      const route = path.slice(0, -'/index.md'.length);
      const expected = belongs(language, route);
      assert.equal(bundle.includes(copy), expected, `llms-${language}.txt and ${route}`);
    }
  }
});

test('a new page is in llms.txt, and in the bundle of its language, without a hand edit', () => {
  const page = (title) => `# ${title}\n\nA paragraph about ${title}.\n`;
  const section = (title, body) => `## ${title}\n\n${body}\n\n`;
  const files = editionWith({
    'docs/guide.md': `# Guide\n\nA paragraph.\n\n${[
      section('Both ways', 'Run it with pytest, or:\n\n```ts\nrun();\n```'),
      section('One runner', 'Run it:\n\n```ts\nrun();\n```'),
      section('One decorator', 'Mark it:\n\n```python\n@eval_case\n```'),
    ].join('')}`,
    'packages/extra/README.md': page('@evalmany/extra'),
    'packages/hidden/README.md': page('@evalmany/hidden'),
    'packages/hidden/package.json': '{"private": true}\n',
    'python/extra/README.md': page('evalmany-extra'),
    'spec/README.md':
      '# Shared contracts\n\nA paragraph.\n\n## Runs and values\n\n- [values.md](values.md)\n- [new.md](new.md)\n- [templates](templates/README.md)\n',
    'spec/new.md': page('A new contract'),
  });
  const index = files.get('llms.txt');
  for (const route of [
    'guide/one-runner',
    'reference/typescript/extra',
    'reference/typescript/hidden',
    'reference/python/extra',
    'spec/new',
  ]) {
    assert.ok(index.includes(`](${SITE}${route}/index.md)`), route);
  }
  const titles = (language) =>
    files
      .get(`llms-${language}.txt`)
      .split('\n')
      .filter((line) =>
        /^# (?!evalmany for)(?:Both|One|@evalmany\/(?:extra|hidden)|evalmany-extra|A new)/.test(
          line,
        ),
      );
  assert.deepEqual(titles('typescript'), ['# Both ways', '# One runner', '# @evalmany/extra']);
  assert.deepEqual(titles('python'), ['# Both ways', '# One decorator', '# evalmany-extra']);
});

test('the build writes the edition into its output, and checks the head of each page', () => {
  inTempDir((dir) => {
    const head = (type) =>
      `<head><link rel="alternate" type="${type}" href="${BASE}/guide/index.md"/><link rel="describedby" href="${BASE}/llms.txt"/></head>`;
    const edition = new Map([
      ['llms.txt', '# evalmany\n'],
      ['guide/index.md', '# Guide\n'],
    ]);
    mkdirSync(join(dir, 'guide'));
    writeFileSync(join(dir, 'guide', 'index.html'), head('text/markdown'));
    publishEdition(dir, edition);
    assert.equal(read(dir, 'llms.txt'), '# evalmany\n');
    assert.equal(read(dir, 'guide/index.md'), '# Guide\n');
    writeFileSync(join(dir, 'guide', 'index.html'), head('text/plain'));
    assert.throws(() => publishEdition(dir, edition), /guide: .*Markdown copy/);
  });
});

test('evalmany init of both CLIs names the llms.txt that the site publishes', () => {
  const rows = JSON.parse(read(REPO, 'spec/fixtures/init/agent-docs.json'));
  assert.ok(here.files.has('llms.txt'));
  for (const { line } of rows) assert.ok(line.endsWith(` ${SITE}llms.txt`), line);
});
