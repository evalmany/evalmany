import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nameProblems, siteLinkProblems, topLevelDirectories } from '../check-docs.mjs';

// Each rule of `check-docs.mjs` gets a repository that breaks it. A rule that stops matching
// would otherwise show only when a real violation landed.

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A new folder that is a Git repository with these files. Nothing is committed or added. */
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'check-docs-'));
  roots.push(root);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const DESIGN = [
  '# Design',
  '',
  '## 5. Architecture',
  '',
  '| Package | Role |',
  '| --- | --- |',
  '| `@trialkit/core` | The core. |',
  '| `trialkit-core` | The Python core. |',
  '',
  '## 6. Core API',
  '',
  '## 11. Events',
  '',
  '| Event | When |',
  '| --- | --- |',
  '| `RunStarted` | At the start. |',
  '',
].join('\n');

/** The smallest repository that passes `nameProblems`: one package, one spec file, one event. */
const NAMED = {
  'CONTRIBUTING.md': [
    '| Path        | Contents |',
    '| ----------- | -------- |',
    '| `docs/`     | Docs     |',
    '| `packages/` | Packages |',
    '| `python/`   | Python   |',
    '| `spec/`     | Spec     |',
    '',
    '| Step | Command     | What  |',
    '| ---- | ----------- | ----- |',
    '| lint | `pnpm lint` | Lint  |',
    '| test | `pnpm test` | Tests |',
    '',
  ].join('\n'),
  'AGENTS.md': 'The folders `docs/`, `packages/`, `python/` and `spec/`.\n',
  'package.json': JSON.stringify({ scripts: { check: 'pnpm lint && pnpm test' } }),
  'docs/design.md': DESIGN,
  'spec/README.md': 'The schema is events.schema.json.\n',
  'spec/schemas/events.schema.json':
    '{\n  "properties": { "type": { "const": "RunStarted" } }\n}\n',
  'packages/core/package.json': JSON.stringify({ name: '@trialkit/core' }),
  'packages/core/README.md': '# @trialkit/core\n',
  'packages/core/src/events.ts': "export interface RunStarted {\n  type: 'RunStarted';\n}\n",
  'python/core/pyproject.toml': '[project]\nname = "trialkit-core"\n',
};

describe('the names that the docs must have', () => {
  it('are all there in a repository that names everything', () => {
    expect(nameProblems(repository(NAMED))).toEqual([]);
  });

  it('include a new top-level directory, which both tables must list', () => {
    const root = repository({ ...NAMED, 'benchmarks/run.mjs': '' });

    expect(nameProblems(root)).toEqual([
      'CONTRIBUTING.md: layout table has no benchmarks/',
      'AGENTS.md: does not mention benchmarks/',
    ]);
  });

  it('leave out Git and installed packages, and a file at the top', () => {
    const root = repository({ ...NAMED, 'node_modules/pkg/index.js': '', LICENSE: '' });

    expect(topLevelDirectories(root)).toEqual(['docs', 'packages', 'python', 'spec']);
    expect(nameProblems(root)).toEqual([]);
  });

  it('include the folder of the workflows, which both tables must list', () => {
    const root = repository({ ...NAMED, '.github/workflows/check.yml': '' });

    expect(topLevelDirectories(root)).toContain('.github');
    expect(nameProblems(root)).toEqual([
      'CONTRIBUTING.md: layout table has no .github/',
      'AGENTS.md: does not mention .github/',
    ]);
  });

  it('fail when Git lists no directory, so that the rule never passes on nothing', () => {
    // The names of the files are fine, and Git ignores each one.
    const root = repository({ ...NAMED, '.gitignore': '*\n' });

    expect(topLevelDirectories(root)).toEqual([]);
    expect(nameProblems(root)).toEqual([`Git lists no directory at the top of ${root}`]);
  });

  it('include each event type, in the schema and in the table of the design', () => {
    const root = repository({
      ...NAMED,
      'packages/core/src/events.ts': "type: 'RunStarted';\ntype: 'CaseStarted';\n",
    });

    expect(nameProblems(root)).toEqual([
      'spec/schemas/events.schema.json: no CaseStarted event',
      'docs/design.md §11: event table has no CaseStarted',
    ]);
  });

  it('fail when the pattern finds no event type: the events would pass unchecked', () => {
    const root = repository({
      ...NAMED,
      'packages/core/src/events.ts': 'export const none = 1;\n',
    });

    expect(nameProblems(root)).toEqual([
      "packages/core/src/events.ts: found no event type (`type: 'Name';`)",
    ]);
  });

  it('include a README with the title of each package, and a line in the design', () => {
    const root = repository({
      ...NAMED,
      'packages/thing/package.json': JSON.stringify({ name: '@trialkit/thing' }),
      'packages/thing/README.md': '# Thing\n',
    });

    expect(nameProblems(root)).toEqual([
      'packages/thing/README.md: missing, or its title is not "# @trialkit/thing"',
      'docs/design.md §5: package list has no line for @trialkit/thing',
    ]);
  });

  it('include a package that has no README at all', () => {
    const root = repository({
      ...NAMED,
      'packages/thing/package.json': JSON.stringify({ name: '@trialkit/thing' }),
    });

    expect(nameProblems(root)).toContain(
      'packages/thing/README.md: missing, or its title is not "# @trialkit/thing"',
    );
  });

  it('include a line in the design for each Python distribution', () => {
    const root = repository({
      ...NAMED,
      'python/thing/pyproject.toml': '[project]\nname = "trialkit-thing"\n',
    });

    expect(nameProblems(root)).toEqual([
      'docs/design.md §5: package list has no line for trialkit-thing',
    ]);
  });

  it('include each spec file in spec/README.md', () => {
    const root = repository({ ...NAMED, 'spec/fixtures/extra.json': '{}' });

    expect(nameProblems(root)).toEqual(['spec/README.md: does not name fixtures/extra.json']);
  });

  it('include each step of pnpm check in the check table of CONTRIBUTING.md', () => {
    const root = repository({
      ...NAMED,
      'package.json': JSON.stringify({ scripts: { check: 'pnpm lint && pnpm smoke' } }),
    });

    expect(nameProblems(root)).toEqual(['CONTRIBUTING.md: check table has no smoke step']);
  });
});

describe('the links and the home page that the site needs', () => {
  const README = [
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

  /** The Markdown that the site makes pages from. `files` replaces some of it. */
  const markdown = (files = {}) => {
    const page = (title) => `# ${title}\n\nA paragraph.\n\n## A part\n\nMore.\n`;
    return repository({
      'README.md': README,
      'docs/guide.md': page('Guide'),
      'docs/design.md': page('Design'),
      'docs/migrating.md': page('Migrating'),
      'docs/comparison.md': page('Comparison'),
      'CONTRIBUTING.md': page('Contributing'),
      'packages/core/README.md': page('@trialkit/core'),
      'python/core/README.md': page('trialkit-core'),
      'examples/minimal/README.md': page('Example: minimal'),
      ...files,
    });
  };

  it('are fine when every link names a file and a heading that exist', async () => {
    const root = markdown({
      'docs/guide.md':
        '# Guide\n\nIntro.\n\n## Part\n\nSee [the design](design.md#a-part) and [the core](../packages/core/README.md).\n',
    });

    expect(await siteLinkProblems(root)).toEqual([]);
  });

  it('name a heading that no longer exists, with the file and the line', async () => {
    const root = markdown({
      'docs/guide.md': '# Guide\n\nIntro.\n\n## Part\n\nSee [the design](design.md#renamed).\n',
    });

    expect(await siteLinkProblems(root)).toEqual([
      'docs/guide.md:7: docs/design.md has no heading "#renamed"',
    ]);
  });

  it('name a file that does not exist', async () => {
    const root = markdown({
      'docs/guide.md': '# Guide\n\nIntro.\n\n## Part\n\nSee [a page](moved.md).\n',
    });

    expect(await siteLinkProblems(root)).toEqual([
      'docs/guide.md:7: moved.md does not exist (docs/moved.md)',
    ]);
  });

  it('name a README that the home page cannot read', async () => {
    const root = markdown({
      'README.md': README.replace('```sh\nnpm install trialkit\n```\n', ''),
    });

    const problems = await siteLinkProblems(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('the landing page needs a ```sh block with the install command');
  });
});
