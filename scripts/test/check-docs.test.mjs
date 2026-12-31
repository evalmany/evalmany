import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planCheck } from '../check.mjs';
import {
  agentsProblems,
  nameProblems,
  siteLinkProblems,
  topLevelDirectories,
} from '../check-docs.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';

// Each rule of `check-docs.mjs` gets a repository that breaks it. A rule that stops matching
// would otherwise show only when a real violation landed.

const scratch = scratchFolders();

it.each(['check-doc-code.mjs', 'check-doc-code-python.mjs'])(
  '%s rejects direct invocation and names the combined check',
  (name) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', name)], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect({ status: result.status, stderr: result.stderr?.trim() }).toEqual({
      status: 1,
      stderr: 'Run node scripts/check-docs.mjs',
    });
  },
);

/** A new folder that is a Git repository with these files. Nothing is committed or added. */
function repository(files) {
  const root = scratch('check-docs-');
  scratchGit(root).git('init', '--quiet');
  writeFiles(root, files);
  return root;
}

const DESIGN = [
  '# Design',
  '',
  '## 5. Architecture',
  '',
  '| Package | Role |',
  '| --- | --- |',
  '| `@evalmany/core` | The core. |',
  '| `evalmany-core` | The Python core. |',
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
    ...planCheck()
      .phases.flat()
      .flatMap(({ steps }) => steps.map((step) => `| ${step} | \`pnpm ${step}\` | Check |`)),
    '',
  ].join('\n'),
  'docs/design.md': DESIGN,
  'spec/README.md': 'The schema is events.schema.json.\n',
  'spec/schemas/events.schema.json':
    '{\n  "properties": { "type": { "const": "RunStarted" } }\n}\n',
  'packages/core/package.json': JSON.stringify({ name: '@evalmany/core' }),
  'packages/core/README.md': '# @evalmany/core\n',
  'packages/core/src/events.ts': "export interface RunStarted {\n  type: 'RunStarted';\n}\n",
  'python/core/pyproject.toml': '[project]\nname = "evalmany-core"\n',
};

describe('the names that the docs must have', () => {
  it('are all there in a repository that names everything', () => {
    expect(nameProblems(repository(NAMED))).toEqual([]);
  });

  it('include a new top-level directory, which the layout table of CONTRIBUTING.md must list', () => {
    const root = repository({ ...NAMED, 'benchmarks/run.mjs': '' });

    expect(nameProblems(root)).toEqual(['CONTRIBUTING.md: layout table has no benchmarks/']);
  });

  it('do not ask AGENTS.md to list a directory: the layout table is the one source', () => {
    const root = repository({ ...NAMED, 'AGENTS.md': 'No directory is named here.\n' });

    expect(nameProblems(root)).toEqual([]);
  });

  it('skip a file beside the packages, such as the AGENTS.md of an area', () => {
    const root = repository({
      ...NAMED,
      'packages/AGENTS.md': '# packages\n',
      'packages/CLAUDE.md': '@AGENTS.md\n',
      'python/AGENTS.md': '# python\n',
      'python/CLAUDE.md': '@AGENTS.md\n',
    });

    expect(nameProblems(root)).toEqual([]);
  });

  it('leave out Git and installed packages, and a file at the top', () => {
    const root = repository({ ...NAMED, 'node_modules/pkg/index.js': '', LICENSE: '' });

    expect(topLevelDirectories(root)).toEqual(['docs', 'packages', 'python', 'spec']);
    expect(nameProblems(root)).toEqual([]);
  });

  it('include the folder of the workflows, which the layout table must list', () => {
    const root = repository({ ...NAMED, '.github/workflows/check.yml': '' });

    expect(topLevelDirectories(root)).toContain('.github');
    expect(nameProblems(root)).toEqual(['CONTRIBUTING.md: layout table has no .github/']);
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
      'packages/thing/package.json': JSON.stringify({ name: '@evalmany/thing' }),
      'packages/thing/README.md': '# Thing\n',
    });

    expect(nameProblems(root)).toEqual([
      'packages/thing/README.md: missing, or its title is not "# @evalmany/thing"',
      'docs/design.md §5: package list has no line for @evalmany/thing',
    ]);
  });

  it('include a package that has no README at all', () => {
    const root = repository({
      ...NAMED,
      'packages/thing/package.json': JSON.stringify({ name: '@evalmany/thing' }),
    });

    expect(nameProblems(root)).toContain(
      'packages/thing/README.md: missing, or its title is not "# @evalmany/thing"',
    );
  });

  it('include a line in the design for each Python distribution', () => {
    const root = repository({
      ...NAMED,
      'python/thing/pyproject.toml': '[project]\nname = "evalmany-thing"\n',
    });

    expect(nameProblems(root)).toEqual([
      'docs/design.md §5: package list has no line for evalmany-thing',
    ]);
  });

  it('include each spec file in a Markdown file of spec/', () => {
    const root = repository({ ...NAMED, 'spec/fixtures/extra.json': '{}' });

    expect(nameProblems(root)).toEqual(['spec/: no Markdown file names fixtures/extra.json']);
  });

  it('accept the name of a spec file in any contract file of spec/, but not in its AGENTS.md', () => {
    const files = { ...NAMED, 'spec/fixtures/extra.json': '{}' };
    const named = repository({ ...files, 'spec/values.md': 'The file extra.json.\n' });
    const inAgents = repository({ ...files, 'spec/AGENTS.md': 'The file extra.json.\n' });

    expect(nameProblems(named)).toEqual([]);
    expect(nameProblems(inAgents)).toEqual(['spec/: no Markdown file names fixtures/extra.json']);
  });

  it('include each step of pnpm check in the check table of CONTRIBUTING.md', () => {
    const root = repository({
      ...NAMED,
      'CONTRIBUTING.md': NAMED['CONTRIBUTING.md'].replace(/^\| smoke .*$/m, ''),
    });

    expect(nameProblems(root)).toEqual(['CONTRIBUTING.md: check table has no smoke step']);
  });
});

describe('the AGENTS.md files that tools read', () => {
  const LIMIT = 32 * 1024;
  const IMPORT = '@AGENTS.md\n';
  const AREA = '# packages\n';

  /** A root file of `size` bytes that names the AGENTS.md of the area. */
  const rootOf = (size) => `${'packages/AGENTS.md'.padEnd(size - 1, '-')}\n`;

  /** The root file and one area, each with a CLAUDE.md. `files` replaces some of it. */
  const agents = (files = {}) =>
    repository({
      'AGENTS.md': rootOf(100),
      'CLAUDE.md': IMPORT,
      'packages/AGENTS.md': AREA,
      'packages/CLAUDE.md': IMPORT,
      ...files,
    });

  const tooLong = (file, bytes) =>
    `${file}: it and the AGENTS.md files above it hold ${bytes} bytes; Codex reads ${LIMIT} (32 KiB) at most`;

  it('are fine when the root file names each area file and each has a CLAUDE.md', () => {
    expect(agentsProblems(agents())).toEqual([]);
  });

  it('hold at most 32 KiB for the files that Codex reads together, by the byte', () => {
    const fits = agents({ 'AGENTS.md': rootOf(LIMIT - AREA.length) });
    const oneByteOver = agents({ 'AGENTS.md': rootOf(LIMIT - AREA.length + 1) });

    expect(agentsProblems(fits)).toEqual([]);
    expect(agentsProblems(oneByteOver)).toEqual([tooLong('packages/AGENTS.md', LIMIT + 1)]);
  });

  it('fail for a root file over 32 KiB, and for each file below it', () => {
    const root = agents({ 'AGENTS.md': rootOf(LIMIT + 1) });

    expect(agentsProblems(root)).toEqual([
      tooLong('AGENTS.md', LIMIT + 1),
      tooLong('packages/AGENTS.md', LIMIT + 1 + AREA.length),
    ]);
  });

  it('count the bytes of a file, not its characters', () => {
    const text = `packages/AGENTS.md${'é'.repeat(LIMIT / 2)}\n`;
    const bytes = Buffer.byteLength(text);

    expect(text.length).toBeLessThan(LIMIT);
    expect(agentsProblems(agents({ 'AGENTS.md': text }))).toEqual([
      tooLong('AGENTS.md', bytes),
      tooLong('packages/AGENTS.md', bytes + AREA.length),
    ]);
  });

  it('add only the files on the way down: a long area file does not hide a sibling', () => {
    const root = agents({
      'AGENTS.md': `packages/AGENTS.md python/AGENTS.md\n${'-'.repeat(LIMIT - 1000)}\n`,
      'packages/AGENTS.md': `${'-'.repeat(900)}\n`,
      'python/AGENTS.md': `${'-'.repeat(900)}\n`,
      'python/CLAUDE.md': IMPORT,
    });

    expect(agentsProblems(root)).toEqual([]);
  });

  it('include a name of each area file in the root file, which a tool at the root does not load', () => {
    const root = agents({ 'AGENTS.md': 'No area is named here.\n' });

    expect(agentsProblems(root)).toEqual(['AGENTS.md: does not name packages/AGENTS.md']);
  });

  it('include a CLAUDE.md that imports each AGENTS.md and holds nothing else', () => {
    const root = agents({
      'AGENTS.md': 'packages/AGENTS.md python/AGENTS.md\n',
      'CLAUDE.md': 'Other rules.\n',
      'packages/CLAUDE.md': '@AGENTS.md\nMore rules.\n',
      'python/AGENTS.md': AREA,
    });

    expect(agentsProblems(root)).toEqual([
      'CLAUDE.md: missing, or it holds more than "@AGENTS.md"',
      'packages/CLAUDE.md: missing, or it holds more than "@AGENTS.md"',
      'python/CLAUDE.md: missing, or it holds more than "@AGENTS.md"',
    ]);
  });

  it('leave out the AGENTS.md of installed packages', () => {
    expect(agentsProblems(agents({ 'node_modules/pkg/AGENTS.md': 'Not ours.\n' }))).toEqual([]);
  });
});

describe('the links and the home page that the site needs', () => {
  const README = [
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
    '## Requirements and install',
    '',
    'What each runner needs.',
    '',
    '| Runner | Install | Run |',
    '| --- | --- | --- |',
    '| pytest | `pip install pytest-evalmany` | `python -m pytest` |',
    '',
    '## Packages',
    '',
    '| Package | Role |',
    '| --- | --- |',
    '| [`@evalmany/core`](packages/core/README.md) | The core. |',
    '',
  ].join('\n');

  const EMPTY_COMPARISON = JSON.stringify({
    snapshot: '2026-01-01',
    notes: [],
    tools: [],
    checklistNotes: {},
    checklists: {},
    features: {},
  });

  /** The Markdown that the site makes pages from. `files` replaces some of it. */
  const markdown = (files = {}) => {
    const page = (title) => `# ${title}\n\nA paragraph.\n\n## A part\n\nMore.\n`;
    return repository({
      'README.md': README,
      'docs/guide.md': page('Guide'),
      'docs/design.md': page('Design'),
      'docs/migrating.md': page('Migrating'),
      'docs/comparison.json': EMPTY_COMPARISON,
      'CONTRIBUTING.md': page('Contributing'),
      'spec/README.md': page('Shared contracts'),
      'examples/history/outcomes/README.md': page('Full PR comments'),
      'examples/metric-recipes/results/SUMMARY.md': page(
        'How well do the judges agree with people?',
      ),
      'packages/core/README.md': page('@evalmany/core'),
      'python/core/README.md': page('evalmany-core'),
      'examples/minimal/README.md': page('Example: minimal'),
      ...files,
    });
  };

  it('are fine when every link names a file and a heading that exist', async () => {
    const root = markdown({
      'docs/guide.md':
        '# Guide\n\nIntro.\n\n## Part\n\nSee [the design](design.md#a-part), [the core](../packages/core/README.md) and [the calibration page](../examples/metric-recipes/results/SUMMARY.md#a-part).\n',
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
      'README.md': README.replace('```sh\nnpm install evalmany\n```\n', ''),
    });

    const problems = await siteLinkProblems(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('the landing page needs a ```sh block with the install command');
  });
});
