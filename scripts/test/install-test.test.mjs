import { execFileSync } from 'node:child_process';
import { symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile } from '../compilers.mjs';
import {
  assertSelfContained,
  cell,
  checkConsumerEvents,
  checkConsumerReport,
  checkInitEvents,
  checkModelPeers,
  noModelSdks,
  packedManifestProblems,
} from '../install-test.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each check of `install-test.mjs` gets an input that breaks it. A check that stops matching
// would otherwise show only when a real violation landed.

const scratch = scratchFolders();

describe('the initialized packed consumer', () => {
  it('requires exactly one complete, passing three-trial run', () => {
    const dir = scratch('install-init-');
    const completed = { type: 'RunCompleted', summary: { ok: true } };
    const result = {
      type: 'CaseCompleted',
      caseId: 'double-charge',
      outcome: 'pass',
      passes: 3,
      failures: 0,
      errors: 0,
    };
    const save = (events) =>
      writeFiles(dir, {
        'run.jsonl': `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
      });
    expect(() => checkInitEvents(dir, 'node-test')).toThrow('expected one');
    save([result, completed]);
    expect(() => checkInitEvents(dir, 'node-test')).not.toThrow();
    save([{ ...result, passes: 2 }, completed]);
    expect(() => checkInitEvents(dir, 'node-test')).toThrow('incomplete or failing');
    save([result, { ...completed, summary: { ok: false } }]);
    expect(() => checkInitEvents(dir, 'node-test')).toThrow('incomplete or failing');
  });
});

describe('a cell of the table of compilers', () => {
  const SETTING = { name: 'node16, CommonJS app', type: 'commonjs' };
  // Line 2 is the Vitest import. Line 3 is the dual core import. The cell admits TS1479 only there.
  const ENTRIES = [
    "import { describeEval } from '@trialkit/node-test';",
    "import { describeEval as describeEvalVitest } from '@trialkit/vitest';",
    "import { defineEval } from '@trialkit/core';",
  ].join('\n');
  const ESM_ERROR =
    'entries.ts(2,1): error TS1479: The current file is a CommonJS module and cannot import an ECMAScript module. Consider writing a dynamic \'import("@trialkit/vitest")\' call.';

  /** The cell for a compiler that is a script: `source` plays the part of `tsc`. */
  function run(source, esmOnly = [], timeoutMs = undefined, setting = SETTING) {
    const dir = scratch('install-test-');
    writeFiles(dir, { 'tsc.mjs': source, 'entries.ts': `${ENTRIES}\n` });
    const compiler = { name: 'typescript', label: 'TypeScript 9.9.9', bin: join(dir, 'tsc.mjs') };
    const problems = [];
    const result = cell(compiler, setting, dir, esmOnly, problems, timeoutMs);
    return { result, problems, compiler, dir };
  }

  it('is a check mark when tsc exits with 0', () => {
    expect(run('')).toMatchObject({ result: '✓', problems: [] });
  });

  it('fails when tsc crashes and prints no error: the exit code alone must not pass', () => {
    const { result, problems } = run('process.exit(134);');

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('tsc exited with 134');
    expect(problems[0]).toContain('(no output)');
  });

  it('fails when tsc exits with 1 and prints a message that is not a TypeScript error', () => {
    const { result, problems } = run("throw new Error('heap out of memory');");

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('tsc exited with 1 and named no error');
    expect(problems[0]).toContain('heap out of memory');
  });

  it('fails for a compile error, and names the file, the code and the text', () => {
    const error = "app.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.";
    const { result, problems } = run(
      `console.log(${JSON.stringify(error)}); process.exitCode = 2;`,
    );

    expect(result).toBe('✗');
    expect(problems).toEqual([
      "TypeScript 9.9.9, node16, CommonJS app:\n    app.ts(3,5) TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it('accepts the TS1479 of an entry that is ESM only, and fails for the TS1479 of another one', () => {
    const source = `console.log(${JSON.stringify(ESM_ERROR)}); process.exitCode = 2;`;

    expect(run(source, ['@trialkit/vitest'])).toMatchObject({
      result: '✓ (1 × TS1479)',
      problems: [],
    });
    const other = run(source, ['@trialkit/jest']);
    expect(other.result).toBe('✗');
    expect(other.problems).toHaveLength(1);
  });

  it('admits TS1479 only for the exact CommonJS import of an ESM-only package', () => {
    const esmOnly = ['trialkit', '@trialkit/studio', '@trialkit/vitest'];
    const source = (location, specifier) =>
      `console.log(${JSON.stringify(
        `${location}: error TS1479: Consider writing a dynamic 'import("${specifier}")' call.`,
      )}); process.exitCode = 2;`;

    expect(run(source('entries.ts(2,1)', '@trialkit/vitest'), esmOnly)).toMatchObject({
      result: '✓ (1 × TS1479)',
      problems: [],
    });

    const core = run(source('entries.ts(3,1)', '@trialkit/core'), esmOnly);
    expect(core.result).toBe('\u2717');
    expect(core.problems).toHaveLength(1);
    expect(core.problems[0]).toContain('@trialkit/core');

    const unrelated = run(source('notes.ts(2,1)', '@trialkit/vitest'), esmOnly);
    expect(unrelated.result).toBe('\u2717');
    expect(unrelated.problems[0]).toContain('notes.ts(2,1)');

    const sameBasename = run(source('other/entries.ts(2,1)', '@trialkit/vitest'), esmOnly);
    expect(sameBasename.result).toBe('✗');
    expect(sameBasename.problems[0]).toContain('other/entries.ts(2,1)');

    const esmApp = run(source('entries.ts(2,1)', '@trialkit/vitest'), esmOnly, undefined, {
      ...SETTING,
      type: 'module',
      name: 'node16, ESM app',
    });
    expect(esmApp.result).toBe('\u2717');
    expect(esmApp.problems[0]).toContain('entries.ts(2,1)');
  });

  // tsc ends with the exit code 1 or 2 when it finds errors. A compiler that ends in another way has
  // checked nothing, whatever it printed before it ended.
  const printsTheEsmError = (ending) => `console.log(${JSON.stringify(ESM_ERROR)}); ${ending}`;

  it.each([1, 2])('accepts the TS1479 of an ESM-only entry when tsc exits with %i', (code) => {
    const { result, problems } = run(printsTheEsmError(`process.exitCode = ${code};`), [
      '@trialkit/vitest',
    ]);

    expect(result).toBe('✓ (1 × TS1479)');
    expect(problems).toEqual([]);
  });

  it.each([134, 3, 137])('fails for the TS1479 of a compiler that exits with %i', (code) => {
    const { result, problems } = run(printsTheEsmError(`process.exitCode = ${code};`), [
      '@trialkit/vitest',
    ]);

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`tsc exited with ${code}`);
  });

  // This test is about a real time limit: the compiler prints the error and does not end.
  it('fails for the TS1479 of a compiler that the time limit stops', () => {
    const { result, problems } = run(
      printsTheEsmError('setTimeout(() => {}, 10_000);'),
      ['@trialkit/vitest'],
      2000,
    );

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('tsc was stopped (ETIMEDOUT)');
  });

  it('is a dash for a compiler that the setting does not use, and runs nothing', () => {
    const { compiler, dir } = run('process.exit(134);');
    const problems = [];

    expect(cell(compiler, { ...SETTING, compilers: ['other'] }, dir, [], problems)).toBe('-');
    expect(problems).toEqual([]);
  });

  it('keeps the lines that continue a diagnostic as a part of its text', () => {
    const { dir, compiler } = run(
      [
        'console.log("a.ts(1,1): error TS2345: Argument is not assignable");',
        'console.log("  to the parameter.");',
        'process.exitCode = 2;',
      ].join('\n'),
    );

    const { diagnostics, failure } = compile(compiler, dir);

    expect(failure).toBe('exited with 2');
    expect(diagnostics).toEqual([
      { at: 'a.ts(1,1)', code: 'TS2345', text: 'Argument is not assignable to the parameter.' },
    ]);
  });
});

describe('the packed manifests', () => {
  const manifest = (name, peers = { '@trialkit/core': '^0.1.0' }) => ({
    name,
    version: '0.1.0',
    peerDependencies: peers,
  });
  const good = () => [
    { name: '@trialkit/core', version: '0.1.0' },
    manifest('@trialkit/vitest'),
    manifest('trialkit'),
    manifest('@trialkit/studio', { '@trialkit/core': '^0.1.0', trialkit: '^0.1.0' }),
  ];

  it('have no problem when the peers name the version of core', () => {
    expect(packedManifestProblems(good())).toEqual([]);
  });

  it('fail for a workspace: range that pnpm pack should have replaced', () => {
    const manifests = good();
    manifests[1] = manifest('@trialkit/vitest', { '@trialkit/core': 'workspace:^' });

    expect(packedManifestProblems(manifests)).toEqual([
      '@trialkit/vitest: the packed package.json has a workspace: range',
    ]);
  });

  it('fail for a peer range of core that is not the caret range of its version', () => {
    const manifests = good();
    manifests[1] = manifest('@trialkit/vitest', { '@trialkit/core': '^0.0.9' });

    expect(packedManifestProblems(manifests)).toEqual([
      '@trialkit/vitest: the packed peer range of @trialkit/core is ^0.0.9, expected ^0.1.0',
    ]);
  });

  it('fail for a Studio package whose peer range of the CLI is not that of its version', () => {
    const manifests = good();
    manifests[3] = manifest('@trialkit/studio', { '@trialkit/core': '^0.1.0', trialkit: '^0.0.1' });

    expect(packedManifestProblems(manifests)).toEqual([
      '@trialkit/studio: the packed peer range of trialkit must be ^0.1.0',
    ]);
  });
});

describe('the report of a packed runner', () => {
  const report = (tests, errors = {}) => {
    const dir = scratch('install-test-');
    writeFiles(dir, { 'runner-report.json': JSON.stringify({ tests, errors }) });
    return join(dir, 'runner-report.json');
  };
  const passed = { name: 'packed pass > case', state: 'passed', errors: [] };
  const failed = { name: 'packed fail > case', state: 'failed', errors: ['expected wrong'] };

  it('accepts the passing test of a passing eval and the failing test of a failing one', () => {
    expect(() =>
      checkConsumerReport(report([passed]), 'vitest', 'pass', 'packed pass', ''),
    ).not.toThrow();
    expect(() =>
      checkConsumerReport(report([failed]), 'vitest', 'fail', 'packed fail', ''),
    ).not.toThrow();
  });

  it('fails when the runner wrote no report', () => {
    const missing = join(scratch('install-test-'), 'runner-report.json');

    expect(() => checkConsumerReport(missing, 'jest', 'pass', 'packed pass', 'output')).toThrow(
      /jest pass eval wrote no runner report:\noutput/,
    );
  });

  it.each([
    ['a failing test of a passing eval', [{ ...passed, state: 'failed' }], 'pass'],
    ['a passing test of a failing eval', [{ ...failed, state: 'passed', errors: [] }], 'fail'],
    ['a test with another name', [{ ...passed, name: 'other > case' }], 'pass'],
    ['no test', [], 'pass'],
    ['two tests', [passed, passed], 'pass'],
    ['an error in a passing test', [{ ...passed, errors: ['boom'] }], 'pass'],
  ])('fails for %s', (_name, tests, verdict) => {
    const suite = `packed ${verdict}`;

    expect(() => checkConsumerReport(report(tests), 'vitest', verdict, suite, '')).toThrow(
      /eval reported /,
    );
  });

  it('fails when the runner reports a file error', () => {
    expect(() =>
      checkConsumerReport(
        report([passed], { 'a.test.mjs': 'boom' }),
        'vitest',
        'pass',
        'packed pass',
        '',
      ),
    ).toThrow(/eval reported /);
  });
});

describe('the events of a packed runner', () => {
  const started = { type: 'RunStarted' };
  const caseDone = (fields = {}) => ({
    type: 'CaseCompleted',
    caseId: 'case',
    outcome: 'pass',
    passes: 1,
    failures: 0,
    errors: 0,
    ...fields,
  });
  const completed = (ok = true) => ({ type: 'RunCompleted', summary: { ok } });
  const results = (...runs) => {
    const dir = scratch('install-test-');
    runs.forEach((events, index) => {
      writeFiles(join(dir, 'eval-results'), {
        [`run-${index}.jsonl`]: `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
      });
    });
    return join(dir, 'eval-results');
  };

  it('accept one complete run with the verdict of the eval', () => {
    const pass = results([started, caseDone(), completed()]);
    const fail = results([
      started,
      caseDone({ outcome: 'fail', passes: 0, failures: 1 }),
      completed(false),
    ]);

    expect(() => checkConsumerEvents(pass, 'node-test', 'pass')).not.toThrow();
    expect(() => checkConsumerEvents(fail, 'node-test', 'fail')).not.toThrow();
  });

  it('fail when the runner wrote no results folder, or more than one run', () => {
    const none = join(scratch('install-test-'), 'eval-results');
    const two = results([started, caseDone(), completed()], [started, caseDone(), completed()]);

    expect(() => checkConsumerEvents(none, 'vitest', 'pass')).toThrow(
      /wrote \[\], expected one run/,
    );
    expect(() => checkConsumerEvents(two, 'vitest', 'pass')).toThrow(/expected one run/);
  });

  it.each([
    ['a run that does not start with RunStarted', [caseDone(), completed()]],
    ['a run that does not end with RunCompleted', [started, completed(), caseDone()]],
    ['a case that failed in a passing eval', [started, caseDone({ outcome: 'fail' }), completed()]],
    ['a case with another id', [started, caseDone({ caseId: 'other' }), completed()]],
    ['an error trial', [started, caseDone({ errors: 1 }), completed()]],
    ['a run that is not ok', [started, caseDone(), completed(false)]],
    ['no case', [started, completed()]],
  ])('fail for %s', (_name, events) => {
    expect(() => checkConsumerEvents(results(events), 'jest', 'pass')).toThrow(/eval emitted /);
  });
});

describe('the Anthropic optional peer install matrix', () => {
  function packages(root, range) {
    for (const [name, manifest] of [
      ['core', { name: '@trialkit/core', version: '0.1.0' }],
      [
        'judge',
        {
          name: '@trialkit/judge',
          version: '0.1.0',
          peerDependencies: {
            '@trialkit/core': '^0.1.0',
            '@anthropic-ai/sdk': range,
          },
          peerDependenciesMeta: { '@anthropic-ai/sdk': { optional: true } },
        },
      ],
    ]) {
      const dir = join(root, name);
      writeFiles(dir, { 'package/package.json': JSON.stringify(manifest) });
      execFileSync('tar', ['-czf', `../${name}.tgz`, 'package'], { cwd: dir, timeout: 120_000 });
    }
    return [join(root, 'judge.tgz'), join(root, 'core.tgz')];
  }

  // Real package managers exercise strict resolution, not a wall-clock bound.
  it('accepts the supported versions and rejects both unsupported boundaries', {
    timeout: 0,
  }, () => {
    const root = scratch('model-peers-');
    const [judge, core] = packages(root, '>=0.91.1 <1.0.0 || ^1.0.0');
    expect(() => checkModelPeers(root, judge, core)).not.toThrow();
  });

  it('fails if an incompatible 0.x SDK is admitted', { timeout: 0 }, () => {
    const root = scratch('model-peers-');
    const [judge, core] = packages(root, '>=0.0.0 <3.0.0');
    expect(() => checkModelPeers(root, judge, core)).toThrow('should fail strict peer resolution');
  });
});

describe('a runner-only consumer', () => {
  it('has no model SDK: a copy in node_modules, or an entry of the pnpm store, fails', () => {
    const clean = scratch('install-test-');
    writeFiles(clean, {
      'node_modules/vitest/package.json': '{}',
      'node_modules/.pnpm/vitest@5/x': '',
    });
    expect(() => noModelSdks(clean)).not.toThrow();

    const copy = scratch('install-test-');
    writeFiles(copy, { 'node_modules/openai/package.json': '{}' });
    expect(() => noModelSdks(copy)).toThrow('openai was installed in a runner-only consumer');

    const stored = scratch('install-test-');
    writeFiles(stored, { 'node_modules/.pnpm/ai@6.0.1/node_modules/ai/package.json': '{}' });
    expect(() => noModelSdks(stored)).toThrow('ai@6.0.1 was pulled into a runner-only consumer');
  });

  it('rejects an Anthropic SDK in node_modules or the pnpm store', () => {
    const copy = scratch('install-test-');
    writeFiles(copy, { 'node_modules/@anthropic-ai/sdk/package.json': '{}' });
    expect(() => noModelSdks(copy)).toThrow(
      '@anthropic-ai/sdk was installed in a runner-only consumer',
    );

    const stored = scratch('install-test-');
    writeFiles(stored, {
      'node_modules/.pnpm/@anthropic-ai+sdk@1.0.0/node_modules/@anthropic-ai/sdk/package.json':
        '{}',
    });
    expect(() => noModelSdks(stored)).toThrow(
      '@anthropic-ai+sdk@1.0.0 was pulled into a runner-only consumer',
    );
  });
});

describe('a deployed project', () => {
  it('has no link that leads outside its folder', () => {
    const outside = scratch('install-test-');
    const dir = scratch('install-test-');
    writeFiles(dir, { 'node_modules/inside/index.js': '' });
    writeFiles(outside, { 'index.js': '' });
    // A junction needs no privilege on Windows; the other systems make a symbolic link.
    symlinkSync(join(dir, 'node_modules', 'inside'), join(dir, 'node_modules', 'near'), 'junction');
    expect(() => assertSelfContained(dir)).not.toThrow();

    symlinkSync(outside, join(dir, 'node_modules', 'far'), 'junction');
    try {
      expect(() => assertSelfContained(dir)).toThrow(/links outside its scratch directory/);
    } finally {
      unlinkSync(join(dir, 'node_modules', 'far'));
      unlinkSync(join(dir, 'node_modules', 'near'));
    }
  });
});
