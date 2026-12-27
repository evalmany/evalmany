import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import GithubSlugger from 'github-slugger';
import { generate } from '../scripts/generate.mjs';
import { parse, toText, walk } from '../scripts/markdown.mjs';
import { sidebar } from '../scripts/navigation.mjs';
import { BASE, GITHUB_URL, RETIRED_ADDRESSES, siteUrl } from '../scripts/repo.mjs';
import { contractsOnDisk } from './contract-files.mjs';

/** Makes the pages of this repository in a temporary folder, and returns what it made. */
function generateHere() {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-site-'));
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
    'evidence/calibration.md',
    'reference/typescript/judge/index.md',
    'reference/python/judge/index.md',
    'examples/index.md',
    'spec.md',
    'spec/values.md',
    'spec/replay.md',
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
  // One page for each example, and the index of the examples.
  assert.equal(
    paths.filter((path) => path.startsWith('examples/')).length,
    readmes('examples').length + 1,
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

/** The heading ids of a generated page, as Starlight makes them. */
function headingIds(text) {
  const slugger = new GithubSlugger();
  const headings = [...walk(parse(text))].filter((node) => node.type === 'heading');
  return new Set(headings.map((heading) => slugger.slug(toText(heading))));
}

/** The links of the pages that go to a page of the docs: `{ path, url, route, hash }`. */
function* pageLinks(pages) {
  for (const [path, text] of pages) {
    for (const node of walk(parse(text))) {
      if (node.type !== 'link' || !node.url.startsWith(`${BASE}/`)) continue;
      const [address, hash = ''] = node.url.slice(BASE.length + 1).split('#');
      const route = address.replace(/\/$/, '');
      // The home page is not a page of the docs, and a report is a file of `public/`.
      if (route !== '' && !route.endsWith('.html')) {
        yield { path, url: node.url, route, hash: decodeURIComponent(hash) };
      }
    }
  }
}

test('every link of the site goes to a page that the site has, and to a heading that the page has', () => {
  const { pages } = generateHere();
  const links = [...pageLinks(pages)];
  assert.ok(links.length > 0);
  const ids = new Map();
  for (const { path, url, route, hash } of links) {
    const page = pages.get(`${route}.md`) ?? pages.get(`${route}/index.md`);
    assert.ok(page, `${path}: ${url} is not a page`);
    if (hash && !ids.has(route)) ids.set(route, headingIds(page));
    assert.ok(!hash || ids.get(route).has(hash), `${path}: ${url} has no such heading`);
  }
});

/** The links of the pages to the repository on GitHub: `{ path, url, repoPath }`. */
function* githubLinks(pages) {
  const prefix = `${GITHUB_URL}/`;
  for (const [path, text] of pages) {
    for (const node of walk(parse(text))) {
      if (node.type !== 'link' || !node.url.startsWith(prefix)) continue;
      const target = /^(?:blob|tree)\/[^/]+\/([^#?]*)/.exec(node.url.slice(prefix.length))?.[1];
      if (target !== undefined) yield { path, url: node.url, repoPath: target.replace(/\/$/, '') };
    }
  }
}

test('each contract of spec/ is a page of the Contracts section, and no page links one on GitHub', () => {
  const { paths, pages } = generateHere();
  const { files, folders } = contractsOnDisk(REPO);
  assert.ok(files.length > 0 && folders.length > 0);
  for (const file of files) assert.ok(paths.includes(file), `${file} is a page`);
  for (const folder of folders) assert.ok(paths.includes(`${folder}.md`), `${folder} is a page`);
  const count = paths.filter((path) => path.startsWith('spec/')).length;
  assert.equal(count, files.length + folders.length);
  // On GitHub, a page must not link the index, a contract file, or a folder of contracts.
  const contracts = new Set(['spec', 'spec/README.md', ...files, ...folders]);
  for (const folder of folders) contracts.add(`${folder}/README.md`);
  for (const { path, url, repoPath } of githubLinks(pages)) {
    assert.ok(!contracts.has(repoPath), `${path}: ${url} is a contract on GitHub`);
  }
  // Pages outside the contracts link to them, and to each folder of contracts.
  const links = [...pageLinks(pages)];
  const outside = links.filter(({ path }) => !path.startsWith('spec'));
  assert.ok(outside.some(({ route }) => route.startsWith('spec/')));
  for (const folder of folders)
    assert.ok(
      links.some(({ route }) => route === folder),
      folder,
    );
});

/** One line for each block of a Markdown text: its type, its heading depth or code language, its text. */
function outline(markdown) {
  return parse(markdown)
    .children.filter((node) => node.type !== 'html')
    .map((node) => `${node.type} ${node.depth ?? node.lang ?? ''}: ${toText(node)}`);
}

test('a contract page keeps each heading, paragraph, list, table and code block of its source', () => {
  const { pages } = generateHere();
  const { files, folders } = contractsOnDisk(REPO);
  const sources = [
    ['spec/README.md', 'spec.md'],
    ...files.map((file) => [file, file]),
    ...folders.map((folder) => [`${folder}/README.md`, `${folder}.md`]),
  ];
  for (const [source, page] of sources) {
    // The title of the source is the title of the page, and the page starts with a note.
    const [, ...blocks] = outline(readFileSync(join(REPO, source), 'utf8'));
    const body = pages.get(page).replace(/^---\n[\s\S]*?\n---\n/, '');
    assert.deepEqual(outline(body), blocks, `${page} keeps the content of ${source}`);
  }
});

test('no Markdown file of the repository names an address that the site left', () => {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'],
    { cwd: REPO, encoding: 'utf8' },
  );
  const named = [];
  for (const file of listed.split('\0').filter(Boolean)) {
    if (!existsSync(join(REPO, file))) continue;
    const text = readFileSync(join(REPO, file), 'utf8');
    for (const address of RETIRED_ADDRESSES) {
      if (text.includes(address)) named.push(`${file} names ${address}`);
    }
  }
  assert.deepEqual(named, []);
});

test('every page of the site is in the sidebar', () => {
  const { paths } = generateHere();
  const slugs = new Set();
  const directories = [];
  const stack = [...sidebar];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.slug !== undefined) slugs.add(item.slug);
    if (item.autogenerate !== undefined) directories.push(item.autogenerate.directory);
    if (Array.isArray(item.items)) stack.push(...item.items);
  }
  const orphans = paths
    .map((path) => path.replace(/(?:\/index)?\.md$/, ''))
    .filter(
      (slug) =>
        !(slugs.has(slug) || directories.some((dir) => slug === dir || slug.startsWith(`${dir}/`))),
    );
  assert.deepEqual(orphans, []);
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
  const { landing, pages } = generateHere();
  assert.ok(landing.tagline.length > 0);
  // Each bullet of the README's "Why evalmany" list is one point of the home page.
  const why =
    readFileSync(join(REPO, 'README.md'), 'utf8').split('## Why evalmany')[1]?.split('\n## ')[0] ??
    '';
  assert.equal(landing.why.length, why.split('\n').filter((line) => line.startsWith('- ')).length);
  assert.ok(landing.why.length > 0);
  assert.ok(landing.install.startsWith('git clone'));
  assert.match(landing.install, /^pnpm install && pnpm build$/m);
  assert.match(
    landing.install,
    /^node \.\.\/\.\.\/scripts\/run-offline\.mjs "pnpm test"\s+# offline:/m,
  );
  assert.doesNotMatch(landing.install, /\bcorepack\b/);
  assert.ok(landing.prerelease.includes(`href="${siteUrl('before-the-first-release')}"`));
  assert.ok(pages.has('before-the-first-release.md'));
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
  assert.deepEqual(ordered.slice(0, 7), [
    'examples/index.md',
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
  const calibration = pages.get('evidence/calibration.md');
  assert.match(calibration, /test it on answers from your app/);
  assert.ok(
    calibration.includes(
      'https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/README.md',
    ),
  );
  assert.doesNotMatch(calibration, /\bWilson\b|Removed after testing/);
  assert.ok(![...pages.keys()].some((path) => path.startsWith('evidence/calibration/')));
});

test('a page that no source makes any more is removed, and other files stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-site-'));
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

test('the CLI reference pages are labelled evalmany (CLI) and keep the package title', () => {
  const { pages } = generateHere();
  for (const path of ['reference/typescript/cli.md', 'reference/python/cli.md']) {
    const page = pages.get(path);
    assert.ok(page, path);
    assert.match(page, /^---\ntitle: "evalmany"\n/);
    assert.ok(page.includes('\n  label: "evalmany (CLI)"\n'), path);
  }
});

/** A repository of the smallest shape that `generate` accepts, whose checklist row cites `source`. */
function smallRepository(root, source) {
  const page = (title) => `# ${title}\n\nA paragraph.\n\n## A part\n\nMore.\n`;
  const readme = [
    '# evalmany',
    '',
    '**Evals in your own tests.**',
    '',
    'The first paragraph.',
    '',
    '> Pre-release: nothing is published yet.',
    '',
    '```sh',
    'npm install evalmany',
    '```',
    '',
    '```ts',
    '// example.test.ts',
    'run();',
    '```',
    '',
    '```sh',
    'npx vitest run evals',
    '```',
    '',
    '```text',
    'output',
    '```',
    '',
    '## Why evalmany',
    '',
    '- **A reason.** Because.',
    '',
    '## Start here',
    '',
    '- [The guide](docs/guide.md)',
    '',
    '## Packages',
    '',
    'Most projects need the core.',
    '',
    '| Package | Role |',
    '| --- | --- |',
    '| [`@evalmany/core`](packages/core/README.md) | The core. |',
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
    evalmany: fact(source),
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
    'spec/README.md': [
      '# Shared contracts',
      '',
      'A paragraph.',
      '',
      '## Runs and values',
      '',
      '| Contract | What it fixes |',
      '| --- | --- |',
      '| [values.md](values.md) | Values |',
      '',
      '## Folders',
      '',
      '- `templates/`: [its README](templates/README.md) is a contract.',
      '',
    ].join('\n'),
    'spec/values.md': page('Values'),
    'spec/templates/README.md': page('Templates'),
    'spec/templates/a.v1.json': '{}\n',
    'examples/history/outcomes/README.md': page('Full PR comments'),
    'examples/metric-recipes/results/SUMMARY.md': page('How well do the judges agree with people?'),
    'packages/core/README.md': page('@evalmany/core'),
    'python/core/README.md': page('evalmany-core'),
    'examples/minimal/README.md': page('Example: minimal'),
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

test('a link of the comparison data that cannot work fails the build, and the message names the page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-site-'));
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

/** Makes the pages of the small repository, with `files` added to it, and returns them by path. */
function generateSmall(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-site-'));
  try {
    const root = join(dir, 'repository');
    smallRepository(root, 'https://example.com/a');
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const out = join(dir, 'docs');
    const paths = generate({ root, out, landing: join(dir, 'landing.json') });
    return new Map(paths.map((path) => [path, readFileSync(join(out, path), 'utf8')]));
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('a link to a contract goes to its page, and one to a renamed heading fails the build', () => {
  const guide = (links) => ({ 'docs/guide.md': `# Guide\n\nSee ${links}.\n` });
  const pages = generateSmall(
    guide(
      '[a contract](../spec/values.md#a-part), [the index](../spec/README.md), [templates](../spec/templates/README.md#a-part), [their folder](../spec/templates/), [a template file](../spec/templates/a.v1.json) and [the examples](../examples)',
    ),
  );
  assert.ok(pages.has('spec/values.md') && pages.has('spec/templates.md'));
  const text = pages.get('guide/index.md');
  assert.ok(text.includes(`[a contract](${siteUrl('spec/values', 'a-part')})`));
  assert.ok(text.includes(`[the index](${siteUrl('spec')})`));
  assert.ok(text.includes(`[templates](${siteUrl('spec/templates', 'a-part')})`));
  assert.ok(text.includes(`[their folder](${siteUrl('spec/templates')})`));
  assert.ok(text.includes(`[a template file](${GITHUB_URL}/blob/main/spec/templates/a.v1.json)`));
  assert.ok(text.includes(`[the examples](${siteUrl('examples')})`));
  assert.throws(
    () => generateSmall(guide('[a contract](../spec/values.md#renamed)')),
    /docs\/guide\.md:3: spec\/values\.md has no heading "#renamed"/,
  );
  assert.throws(
    () => generateSmall(guide('[templates](../spec/templates/README.md#renamed)')),
    /docs\/guide\.md:3: spec\/templates\/README\.md has no heading "#renamed"/,
  );
});

test('the examples index lists each example with its folder; the sidebar labels it by its title', () => {
  const pages = generateSmall({
    'examples/agent/README.md':
      '# Example: support agent\n\nChecks orders | and tools. Then more.\n',
    'examples/zeta/README.md': '# A title without the lead\n\nText.\n',
  });
  const index = pages.get('examples/index.md');
  assert.match(index, /^editUrl: false$/m);
  assert.deepEqual(
    index.split('\n').filter((line) => line.startsWith('| [')),
    [
      `| [Minimal](${siteUrl('examples/minimal')}) | A paragraph. | \`examples/minimal\` |`,
      `| [Support agent](${siteUrl('examples/agent')}) | Checks orders \\| and tools. Then more. | \`examples/agent\` |`,
      `| [A title without the lead](${siteUrl('examples/zeta')}) | Text. | \`examples/zeta\` |`,
    ],
  );
  assert.match(pages.get('examples/agent.md'), /\n {2}label: "Support agent"\n/);
  assert.match(pages.get('examples/minimal.md'), /^---\ntitle: "Example: minimal"\n/);
});

test('the examples index keeps the link, the summary and the folder of an example whose text has table marks', () => {
  const pages = generateSmall({
    'examples/agent/README.md':
      '# Example: record | replay\n\nChecks *orders*, [and] `tools` | then <more>. Then more.\n',
  });
  const rows = [...walk(parse(pages.get('examples/index.md')))].filter(
    (node) => node.type === 'tableRow',
  );
  const row = rows.find((candidate) => toText(candidate).endsWith('examples/agent'));
  assert.deepEqual(row.children.map(toText), [
    'Record | replay',
    'Checks orders, [and] tools | then <more>. Then more.',
    'examples/agent',
  ]);
  const links = [...walk(row)].filter((node) => node.type === 'link');
  assert.deepEqual(
    links.map((node) => node.url),
    [siteUrl('examples/agent')],
  );
});

test('a link to an address that the site left fails the build, with the file and the line', () => {
  const [old] = RETIRED_ADDRESSES;
  assert.throws(
    () =>
      generateSmall({ 'docs/guide.md': `# Guide\n\nSee [the comparison](${old}/comparison/).\n` }),
    /docs\/guide\.md:3: \S+\/comparison\/ is an old address of the site, which is at /,
  );
});

test('the packages page keeps the lead-in of the README before its tables', () => {
  const page = generateSmall().get('reference/index.md');
  assert.match(page, /Most projects need the core\.\n\n\| Package \| Role \|/);
});
