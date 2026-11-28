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
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

import { test } from 'node:test';
import { generate } from '../scripts/generate.mjs';
import { parse, toText, walk } from '../scripts/markdown.mjs';
import { sidebar } from '../scripts/navigation.mjs';
import { BASE, GITHUB_URL, siteUrl } from '../scripts/repo.mjs';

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
    'comparison/deepeval-checklist.md',
    'reference/index.md',
    'reference/typescript/core.md',
    'reference/python/pytest.md',
    'examples/minimal.md',
    'examples/support-triage.md',
    'guide/gate-a-pull-request.md',
    'evidence/pr-outcomes.md',
    'evidence/calibration/wave-1-results.md',
    'evidence/calibration/wave-2-results.md',
    'reference/typescript/judge/index.md',
    'reference/python/judge/index.md',
    'spec.md',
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
    paths.filter((path) => /^reference\/(typescript|python)\/[^/]+(?:\/index)?\.md$/.test(path))
      .length,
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

test('the comparison and the DeepEval checklist are made from docs/comparison.json', () => {
  const { pages } = generateHere();
  const data = JSON.parse(readFileSync(join(REPO, 'docs/comparison.json'), 'utf8'));
  const main = pages.get('comparison.md');
  const checklist = pages.get('comparison/deepeval-checklist.md');
  assert.match(main, /^---\ntitle: "Tool comparison"\n/);
  assert.match(checklist, /^---\ntitle: "DeepEval metric checklist"\n/);
  // A person edits the data, so the edit link of both pages and the link to the data go there.
  const edit = `editUrl: "${GITHUB_URL}/edit/main/docs/comparison.json"`;
  assert.ok(main.includes(edit) && checklist.includes(edit));
  assert.ok(main.includes(`](${GITHUB_URL}/blob/main/docs/comparison.json)`));
  // Each row of the data is a row of exactly one page.
  const rowOf = (page, { feature }) => page.includes(`\n| ${feature} |`);
  for (const row of Object.values(data.features.DeepEval)) {
    assert.ok(rowOf(main, row) && !rowOf(checklist, row), row.feature);
  }
  for (const row of Object.values(data.checklists.DeepEval)) {
    assert.ok(rowOf(checklist, row) && !rowOf(main, row), row.feature);
  }
  // The pages link each other by the public address, which became a link of the site.
  assert.ok(main.includes(`](${siteUrl('comparison/deepeval-checklist')})`));
  assert.ok(checklist.includes(`](${siteUrl('comparison')})`));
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
  assert.ok(landing.install.startsWith('git clone'));
  assert.match(landing.install, /^pnpm install && pnpm build$/m);
  assert.match(landing.install, /^pnpm test\s+# offline:/m);
  assert.doesNotMatch(landing.install, /\bcorepack\b/);
  for (const setup of [
    'Node.js 22.23.4–24',
    '<code>corepack enable pnpm</code>',
    'Node.js 25 or later',
    '<code>npm install --global pnpm@12.16.1</code>',
  ]) {
    assert.ok(landing.prerelease.includes(setup), `the landing page retains ${setup}`);
  }
  for (const note of ['earlyStop', 'labels', 'regression', 'watch mode', 'eval-results/']) {
    assert.ok(landing.caption.includes(note), `the landing page retains ${note}`);
  }
  assert.ok(landing.example.code.includes('describeEval'));
});

test('install, reports and the example stay on the site', () => {
  const { pages, landing } = generateHere();
  assert.equal(landing.outputTitle, 'npx vitest run --reporter=verbose');
  assert.ok(landing.prerelease.includes(siteUrl('before-the-first-release')));
  assert.equal(landing.prerelease.includes('github.com'), false);
  const guide = pages.get('guide/index.md');
  assert.ok(guide.includes(`](${siteUrl('requirements-and-install')})`));
  assert.match(
    pages.get('requirements-and-install.md'),
    /`npm install --save-dev @trialkit\/core @trialkit\/vitest vitest`/,
  );
  assert.ok(pages.has('before-the-first-release.md'));
  assert.match(
    pages.get('reports-and-ci.md'),
    /^npx trialkit report eval-results --out eval-results\/report\.html$/m,
  );
  assert.ok(landing.start.some((item) => item.includes(siteUrl('examples/minimal'))));
});

test('navigation targets exist, quickstarts come first, and evidence is separate from procedures', () => {
  const { pages } = generateHere();
  const check = (items) => {
    for (const item of items) {
      if (item.slug) {
        assert.ok(
          pages.has(`${item.slug}.md`) || pages.has(`${item.slug}/index.md`),
          `${item.slug} has a page`,
        );
      }
      if (item.items) check(item.items);
    }
  };
  check(sidebar);
  const ordered = [...pages.entries()]
    .filter(([path]) => path.startsWith('examples/'))
    .sort(
      ([, a], [, b]) => Number(/order: (\d+)/.exec(a)?.[1]) - Number(/order: (\d+)/.exec(b)?.[1]),
    )
    .map(([path]) => path);
  assert.deepEqual(ordered.slice(0, 6), [
    'examples/minimal.md',
    'examples/quickstart-pytest.md',
    'examples/replay.md',
    'examples/history.md',
    'examples/blackbox.md',
    'examples/agent.md',
  ]);
  assert.ok(!pages.get('guide/what-a-reviewer-sees-on-a-pull-request.md').includes('report:start'));
  assert.ok(pages.get('evidence/pr-outcomes.md').includes('HTTP 503'));
  assert.ok(pages.get('evidence/pr-outcomes.md').includes('No recording matches'));
  assert.ok(pages.get('evidence/calibration/wave-1-results.md').includes('ifeval-1713'));
  assert.ok(pages.get('evidence/calibration/wave-2-results.md').includes('constructed'));
});

test('a page that no source makes any more is removed, and other files stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    const out = join(dir, 'docs');
    mkdirSync(join(out, 'guide'), { recursive: true });
    mkdirSync(join(out, 'comparison'), { recursive: true });
    mkdirSync(join(out, 'blog'), { recursive: true });
    writeFileSync(join(out, 'guide', 'old-section.md'), 'old');
    writeFileSync(join(out, 'comparison', 'old-checklist.md'), 'old');
    writeFileSync(join(out, 'comparison.md'), 'old');
    writeFileSync(join(out, 'blog', 'post.md'), 'mine');
    generate({ out, landing: join(dir, 'landing.json') });
    assert.ok(!readdirSync(join(out, 'guide')).includes('old-section.md'));
    // The checklist pages are in a folder of their own: a page of a tool that has no checklist
    // any more goes, and the page of the comparison is made again.
    assert.ok(!readdirSync(join(out, 'comparison')).includes('old-checklist.md'));
    assert.match(
      readFileSync(join(out, 'comparison.md'), 'utf8'),
      /^---\ntitle: "Tool comparison"/,
    );
    assert.equal(readFileSync(join(out, 'blog', 'post.md'), 'utf8'), 'mine');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

/** A repository of the smallest shape that `generate` accepts, whose checklist row cites `source`. */
function smallRepository(root, source) {
  const page = (title) => `# ${title}\n\nA paragraph.\n\n## A part\n\nMore.\n`;
  const readme = [
    '# trialkit',
    '',
    '**Evals in your own tests.**',
    '',
    'The first paragraph.',
    '',
    '> Pre-release: nothing is published yet.',
    '',
    '```sh',
    'npm install trialkit',
    '```',
    '',
    '```ts',
    '// example.test.ts',
    'run();',
    '```',
    '',
    '```text',
    'output',
    '```',
    '',
    '## Why trialkit',
    '',
    '- **A reason.** Because.',
    '',
    '## Start here',
    '',
    '- [The guide](docs/guide.md)',
    '',
    '## Packages',
    '',
    '| Package | Role |',
    '| --- | --- |',
    '| [`@trialkit/core`](packages/core/README.md) | The core. |',
    '',
  ].join('\n');
  const fact = (url) => ({
    value: 'A claim',
    source: url,
    retrieved: '2026-01-01',
    method: 'Read it',
    verified: true,
  });
  const row = {
    feature: 'First',
    status: 'parity',
    tool: fact('https://example.com/a'),
    trialkit: fact(source),
  };
  const comparison = {
    snapshot: '2026-01-01',
    notes: [],
    tools: [{ name: 'DeepEval', facts: { version: fact('https://example.com/deepeval') } }],
    checklistNotes: {},
    checklists: { DeepEval: { first: row } },
    features: {},
  };
  const files = {
    'README.md': readme,
    'docs/guide.md': page('Guide'),
    // The status legend of a comparison page links this heading.
    'docs/design.md': `${page('Design')}\n## 3. Goals and non-goals\n\nText.\n`,
    'docs/migrating.md': page('Migrating'),
    'docs/comparison.json': JSON.stringify(comparison),
    'CONTRIBUTING.md': page('Contributing'),
    'spec/README.md': page('Shared contracts'),
    'examples/history/outcomes/README.md': page('Full PR comments'),
    'examples/metric-recipes/results/README.md': page('Metric calibration evidence'),
    'packages/core/README.md': page('@trialkit/core'),
    'python/core/README.md': page('trialkit-core'),
    'examples/minimal/README.md': page('Example: minimal'),
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

test('a link of the comparison data that cannot work fails the build, and the message names the page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    const made = (source) => {
      const root = join(dir, 'repository');
      rmSync(root, { recursive: true, force: true });
      smallRepository(root, source);
      return () => generate({ root, out: join(dir, 'docs'), landing: join(dir, 'landing.json') });
    };
    assert.ok(
      made(`${GITHUB_URL}/blob/main/docs/guide.md#a-part`)().includes(
        'comparison/deepeval-checklist.md',
      ),
    );
    assert.throws(
      made(`${GITHUB_URL}/blob/main/docs/guide.md#missing`),
      /docs\/comparison\.json \(the page comparison\/deepeval-checklist\):\d+: docs\/guide\.md has no heading "#missing"/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});
