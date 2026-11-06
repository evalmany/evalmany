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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

import { test } from 'node:test';
import { generate } from '../scripts/generate.mjs';
import { parse, toText, walk } from '../scripts/markdown.mjs';
import { BASE } from '../scripts/repo.mjs';

/** Makes the pages of this repository in a temporary folder, and returns what it made. */
function generateHere() {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    const out = join(dir, 'docs');
    const landing = join(dir, 'landing.json');
    const paths = generate({ out, landing });
    const pages = new Map(paths.map((path) => [path, readFileSync(join(out, path), 'utf8')]));
    return { paths, pages, landing: JSON.parse(readFileSync(landing, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('the Markdown of this repository makes the pages of the site', () => {
  const { paths, pages } = generateHere();
  for (const path of [
    'guide/index.md',
    'design/index.md',
    'migrating.md',
    'contributing.md',
    'comparison.md',
    'reference/index.md',
    'reference/typescript/core.md',
    'reference/python/pytest.md',
    'examples/minimal.md',
    'examples/support-triage.md',
  ]) {
    assert.ok(paths.includes(path), `${path} is a page`);
    assert.match(pages.get(path), /^---\ntitle: ".+"\n/);
  }
  // One page for each `##` section of the guide, and one for each README of a package or example.
  assert.ok(paths.filter((path) => path.startsWith('guide/')).length > 5);
  const readmes = (root) =>
    readdirSync(join(REPO, root)).filter((name) => existsSync(join(REPO, root, name, 'README.md')));
  const packages = ['packages', 'python'].flatMap(readmes);
  assert.equal(
    paths.filter((path) => /^reference\/(typescript|python)\//.test(path)).length,
    packages.length,
  );
  assert.equal(
    paths.filter((path) => path.startsWith('examples/')).length,
    readmes('examples').length,
  );
  const index = parse(pages.get('reference/index.md'));
  const groups = index.children
    .filter((node) => node.type === 'heading' && ['TypeScript', 'Python'].includes(toText(node)))
    .map((heading) => {
      const table = index.children
        .slice(index.children.indexOf(heading) + 1)
        .find((node) => node.type === 'table');
      return {
        language: toText(heading),
        links: [...walk(table)].filter((node) => node.type === 'link').map((node) => node.url),
      };
    });
  assert.deepEqual(
    groups.map(({ language }) => language),
    ['TypeScript', 'Python'],
  );
  for (const [language, root] of [
    ['typescript', 'packages'],
    ['python', 'python'],
  ]) {
    const group = groups.find(({ language: name }) => name.toLowerCase() === language);
    assert.ok(group.links.every((url) => url.startsWith(`${BASE}/reference/${language}/`)));
    assert.deepEqual(
      group.links.map((url) => url.split('/').filter(Boolean).at(-1)).sort(),
      readmes(root).sort(),
    );
  }
});

test('no link of a page points into the repository: each is a link of the site or an address', () => {
  const { pages } = generateHere();
  for (const [path, text] of pages) {
    for (const node of walk(parse(text))) {
      if (node.type !== 'link') continue;
      const ok = /^(?:https?:|mailto:|#)/.test(node.url) || node.url.startsWith(`${BASE}/`);
      assert.ok(ok, `${path}: ${node.url}`);
    }
  }
});

test('the home page has the words of the README', () => {
  const { landing } = generateHere();
  assert.ok(landing.tagline.length > 0);
  // Each bullet of the README's "Why trialkit" list is one point of the home page.
  const why =
    readFileSync(join(REPO, 'README.md'), 'utf8').split('## Why trialkit')[1]?.split('\n## ')[0] ??
    '';
  assert.equal(landing.why.length, why.split('\n').filter((line) => line.startsWith('- ')).length);
  assert.ok(landing.why.length > 0);
  assert.ok(landing.install.startsWith('npm install'));
  assert.ok(landing.example.code.includes('describeEval'));
});

test('a page that no source makes any more is removed, and other files stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    const out = join(dir, 'docs');
    mkdirSync(join(out, 'guide'), { recursive: true });
    mkdirSync(join(out, 'blog'), { recursive: true });
    writeFileSync(join(out, 'guide', 'old-section.md'), 'old');
    writeFileSync(join(out, 'blog', 'post.md'), 'mine');
    generate({ out, landing: join(dir, 'landing.json') });
    assert.ok(!readdirSync(join(out, 'guide')).includes('old-section.md'));
    assert.equal(readFileSync(join(out, 'blog', 'post.md'), 'utf8'), 'mine');
  } finally {
    rmSync(dir, { recursive: true });
  }
});
