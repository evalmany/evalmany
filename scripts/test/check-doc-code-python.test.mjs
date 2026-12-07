import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { pythonDocCodeProblems, pythonDocs } from '../check-doc-code-python.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each rule of `check-doc-code-python.mjs` gets a doc that breaks it. A rule that stops matching
// would otherwise show only when a real doc went wrong. The checks that need mypy use the
// Python workspace and the replay SDK cache, as `pnpm check:docs` does.

const scratch = scratchFolders();

/** A Markdown text: the lines, then a block of `code` in `language` (the fence is on line 3). */
const doc = (code, language = 'python') => `# Doc\n\n\`\`\`${language}\n${code}\n\`\`\`\n`;

/** App modules for the tests, independent of the documentation fixtures. */
function appFolder() {
  const dir = scratch('check-doc-code-python-app-');
  writeFiles(dir, {
    'shop.py': 'def price(sku: str) -> int:\n    raise NotImplementedError\n',
  });
  return dir;
}

const workspaceMypy = { label: 'mypy', command: 'uv', args: ['run', '--no-sync', 'mypy'] };
const problemsOf = (sources, options = {}) =>
  pythonDocCodeProblems({ sources, app: appFolder(), mypy: workspaceMypy, ...options });

describe('pythonDocs', () => {
  it('lists the guide and the migration notes, then the contracts of spec/, then the README of each Python package and each example', () => {
    const root = scratch('check-doc-code-python-docs-');
    writeFiles(root, {
      'python/scorers/README.md': '# trialkit-scorers\n',
      'python/core/README.md': '# trialkit-core\n',
      'python/AGENTS.md': 'Rules.\n',
      'spec/values.md': '# Values\n',
      'spec/CLAUDE.md': '@AGENTS.md\n',
      'examples/minimal/README.md': '# minimal\n',
    });

    expect(pythonDocs(root)).toEqual([
      'docs/guide.md',
      'docs/migrating.md',
      'spec/values.md',
      'python/core/README.md',
      'python/scorers/README.md',
      'examples/minimal/README.md',
    ]);
  });

  it('lists the docs of this repository, with the README of the core package, a contract of spec/ and the README of an example', () => {
    expect(pythonDocs()).toEqual(
      expect.arrayContaining([
        'python/core/README.md',
        'spec/values.md',
        'examples/quickstart-pytest/README.md',
      ]),
    );
  });
});

// The compiler has 300 s; 120 s remains for setup and cleanup.
describe('pythonDocCodeProblems', { timeout: 300_000 + 120_000 }, () => {
  it('finds nothing in a doc whose code type-checks', () => {
    expect(problemsOf({ 'docs/a.md': doc('count: int = 1\nlabel = str(count)') })).toEqual([]);
  });

  it('names the doc and the line of a type error, in the order of the docs', () => {
    const sources = {
      'docs/b.md': doc('fine = 1\nwrong: int = "text"'),
      'docs/a.md': doc('wrong: str = 1'),
    };

    const problems = problemsOf(sources);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^docs\/b\.md:5: assignment: /);
    expect(problems[1]).toMatch(/^docs\/a\.md:4: assignment: /);
  });

  it('reports a syntax error with the line of its doc', () => {
    const problems = problemsOf({ 'docs/a.md': doc('fine = 1\ndef broken(:\n    pass') });

    expect(problems.length).toBeGreaterThan(0);
    for (const problem of problems) expect(problem).toMatch(/^docs\/a\.md:5: syntax: /);
  });

  it('checks a block against the packages of this repository', () => {
    const code = [
      'from trialkit.core import EvalCase',
      '',
      'fine = EvalCase(id="a", input="x")',
      'wrong = EvalCase(id=1, input="x")',
    ].join('\n');

    const problems = problemsOf({ 'docs/a.md': doc(code) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:7: arg-type: /);
  });

  it('checks the real OpenAI and httpx2 types without syncing the project environment', () => {
    const code = [
      'import httpx2',
      'from openai import OpenAI',
      'client = OpenAI(http_client=httpx2.Client())',
      'wrong = OpenAI(http_client=1)',
    ].join('\n');

    const workspaceEnv = join(scratch('trialkit-doc-project-'), '.venv');
    vi.stubEnv('UV_PROJECT_ENVIRONMENT', workspaceEnv);
    try {
      const problems = problemsOf({ 'docs/a.md': doc(code) }, { mypy: undefined });
      expect(problems).toEqual([expect.stringMatching(/^docs\/a\.md:7: arg-type: /)]);
      expect(existsSync(workspaceEnv)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('checks the types of imported app names', () => {
    const code = 'from shop import price\ntext: str = price("a")';
    const problems = problemsOf({ 'docs/a.md': doc(code) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:5: assignment: /);
  });

  it('requires a block to import or define its app names', () => {
    const problems = problemsOf({ 'docs/a.md': doc('cost = price("a")') });

    expect(problems).toEqual([expect.stringMatching(/^docs\/a\.md:4: name-defined: .*price.*$/)]);
  });

  it('lets a block import a module of the app, and reports a missing module', () => {
    const code = ['from shop import price', 'from nothing import thing', '', 'cost = price("a")'];

    const problems = problemsOf({ 'docs/a.md': doc(code.join('\n')) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^docs\/a\.md:5: import-not-found: .*nothing.* \(declare imported app modules in scripts\/doc-code-python\/\)$/,
    );
  });

  it('refuses a top-level await, so that a test body is a function that takes the fixtures', () => {
    const problems = problemsOf({ 'docs/a.md': doc('import asyncio\n\nawait asyncio.sleep(0)') });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:6: top-level-await: /);
  });

  it('refuses a function with no types, also a test that takes fixtures', () => {
    const code = ['def test_billing(eval_run):', '    assert eval_run("a") == "billing"'].join(
      '\n',
    );

    const problems = problemsOf({ 'docs/a.md': doc(code) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:4: no-untyped-def: /);
  });

  it('refuses a function with some types, and checks the body of a typed one', () => {
    const code = [
      'def partial(text: str, count) -> str:',
      '    return text',
      '',
      '',
      'def typed() -> None:',
      '    count: int = "text"',
    ].join('\n');

    const problems = problemsOf({ 'docs/a.md': doc(code) });

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^docs\/a\.md:4: no-untyped-def: /);
    expect(problems[1]).toMatch(/^docs\/a\.md:9: assignment: /);
  });

  it('type-checks a test that takes the fixtures with the types of trialkit.pytest', () => {
    const code = [
      'from trialkit.pytest import AsyncRunFixture, RunFixture',
      '',
      '',
      'def test_sync(eval_run: RunFixture) -> None:',
      '    assert eval_run("a") == "a"',
      '',
      '',
      'async def test_async(eval_run: AsyncRunFixture) -> None:',
      '    assert await eval_run("a") == "a"',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([]);
  });

  it('reports a call of an async fixture that the test does not await', () => {
    const code = [
      'from trialkit.pytest import AsyncRunFixture',
      '',
      '',
      'async def test_async(eval_run: AsyncRunFixture) -> None:',
      '    assert eval_run("a") == "a"',
    ].join('\n');

    const problems = problemsOf({ 'docs/a.md': doc(code) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:8: comparison-overlap: /);
  });

  it('leaves out a block that has its reason above it', () => {
    const text = [
      '# Doc',
      '',
      '<!-- not type-checked: the API of another tool -->',
      '```python',
      'another.tool(1 + "a")',
      '```',
      '',
      '```python',
      'fine = 1',
      '```',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': text })).toEqual([]);
  });

  it('fails for a doc with no Python block, so that the check never passes on nothing', () => {
    expect(problemsOf({ 'docs/a.md': '# Doc\n\nNo code.\n' })).toEqual([
      'docs/a.md: found no Python block to check',
    ]);
    // A block of another language is no block.
    expect(problemsOf({ 'docs/a.md': doc('const a = 1;', 'ts') })).toEqual([
      'docs/a.md: found no Python block to check',
    ]);
  });

  it('fails for a doc whose blocks are all left out, so that opting out cannot empty the check', () => {
    const text = [
      '# Doc',
      '',
      '<!-- not type-checked: the API of another tool -->',
      '```python',
      'another.tool()',
      '```',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': text })).toEqual([
      'docs/a.md: found no Python block to check',
    ]);
  });

  it('type-checks the blocks of a contract of spec/ and of the README of an example, and lets them have none', () => {
    const wrong = 'wrong: int = "text"';

    for (const file of ['spec/a.md', 'examples/a/README.md']) {
      const problems = problemsOf({ [file]: doc(wrong) });

      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(new RegExp(`^${file.replace('.', '\\.')}:4: assignment: `));
    }
    expect(
      problemsOf({
        'spec/a.md': '# Spec\n\nNo code.\n',
        'examples/a/README.md': '# a\n\nNo code.\n',
      }),
    ).toEqual([]);
  });

  it('lets the migration notes have no block, and checks the blocks that they have', () => {
    expect(problemsOf({ 'docs/migrating.md': '# Migrating\n\nTypeScript only.\n' })).toEqual([]);

    const problems = problemsOf({ 'docs/migrating.md': doc('wrong: int = "text"') });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/migrating\.md:4: assignment: /);
  });
});

// The fake compiler has the same 300 s child guard and 120 s setup/cleanup allowance.
describe('pythonDocCodeProblems with a mypy that is not mypy', {
  timeout: 300_000 + 120_000,
}, () => {
  /** A command that stands for mypy: a script that prints `lines` and exits with `code`. */
  const mypy = (lines, code) => {
    const dir = scratch('check-doc-code-python-mypy-');
    const script = join(dir, 'mypy.mjs');
    writeFileSync(
      script,
      `console.log(${JSON.stringify(lines.join('\n'))});\nprocess.exit(${code});\n`,
    );
    return { label: 'fake', command: process.execPath, args: [script] };
  };

  const source = { 'docs/a.md': doc('x = 1') };

  it('does not pass when mypy ends in another way than with its codes for errors', () => {
    const problems = problemsOf(source, { mypy: mypy([], 7) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^fake exited with 7 and named no error.*: \(no output\)$/);
  });

  it('does not pass when mypy fails and names no error', () => {
    const problems = problemsOf(source, { mypy: mypy(['usage: mypy'], 2) });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^fake exited with 2 and named no error.*: usage: mypy$/);
  });

  it('does not count the errors of a run that crashed after it printed them', () => {
    const crashed = mypy(['block_1.py:3:1: error: x  [assignment]'], 7);

    expect(problemsOf(source, { mypy: crashed })).toEqual([
      'fake exited with 7, so its errors do not count: block_1.py:3:1: error: x  [assignment]',
    ]);
  });

  it('does not pass when the command is missing', () => {
    const missing = { label: 'fake', command: 'trialkit-no-such-command', args: [] };

    const problems = problemsOf(source, { mypy: missing });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^fake was stopped \(ENOENT\) and named no error/);
  });

  it('passes when mypy exits with 0', () => {
    expect(problemsOf(source, { mypy: mypy([], 0) })).toEqual([]);
  });
});
