import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { compile, findCompilers } from '../compilers.mjs';
import {
  anthropicPeerConflict,
  assertSelfContained,
  cell,
  checkConsumerEvents,
  checkConsumerReport,
  checkInitEvents,
  checkModelPeer,
  loadLine,
  MODEL_PEER_CASES,
  noModelSdks,
  packedManifestProblems,
} from '../install-test.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each check of `install-test.mjs` gets an input that breaks it. A check that stops matching
// would otherwise show only when a real violation landed.

const scratch = scratchFolders();

it('loads each packed entry and only excuses a known absent peer', () => {
  const dir = scratch('install-entry-load-');
  const peer = 'trialkit-test-absent-peer';
  const absent = `module.require('${peer}/part')`;
  const cases = [
    ['lazy-ok', 'index.cjs', `module.exports = () => ${absent};`],
    [
      'lazy-broken',
      'index.cjs',
      `module.exports = () => ${absent}; throw new Error('not initialized');`,
    ],
    ['eager-cjs', 'index.cjs', `module.exports = ${absent};`],
    ['eager-esm', 'index.mjs', `import '${peer}/part';`],
    ['missing-file', 'index.cjs', `exports.load = () => ${absent}; require('./absent.cjs');`],
    ['installed-root', 'index.cjs', "require('trialkit-test-present-peer/absent');"],
  ];
  const entries = cases.map(([name, file, source]) => {
    const packageDir = join(dir, 'node_modules', name);
    writeFiles(packageDir, { 'package.json': JSON.stringify({ main: file }), [file]: source });
    return { specifier: name, peers: new Set([peer, 'trialkit-test-present-peer']) };
  });
  writeFiles(join(dir, 'node_modules/trialkit-test-present-peer'), {
    'index.js': 'exports.a = 1;',
  });
  writeFiles(join(dir, 'node_modules/@trialkit/cases'), {
    'package.json': '{"exports":{"./write":"./write.cjs"}}',
    'write.cjs': `module.exports = ${absent};`,
  });
  entries.push({ specifier: '@trialkit/cases/write', peers: new Set([peer]) });
  const problems = [];
  const report = loadLine(dir, entries, problems);
  expect(problems).toEqual(
    ['import', 'require'].flatMap((kind) => [
      expect.stringContaining(`${kind} of lazy-broken: not initialized`),
      expect.stringContaining(`${kind} of missing-file:`),
      expect.stringContaining(`${kind} of installed-root:`),
      expect.stringContaining(`${kind} of @trialkit/cases/write:`),
    ]),
  );
  expect(report).toContain(`eager-cjs → ${peer}`);
  expect(report).toContain(`eager-esm → ${peer}`);
  expect(report).not.toContain('lazy-ok');
});

describe('packed entry lookup without external peers', () => {
  const peer = 'trialkit-test-host-peer';

  function consumer(root, request = peer) {
    const flat = join(root, 'flat');
    writeFiles(join(flat, 'node_modules/@trialkit/cases'), {
      'package.json': JSON.stringify({
        exports: {
          './write': './write.cjs',
          './optional': { import: './optional.mjs', require: './optional.cjs' },
        },
      }),
      'write.cjs': [
        "require('node:fs').writeFileSync('entry-executed', '');",
        `const id = '${request}'; module.exports = require.resolve(id);`,
      ].join('\n'),
      'optional.mjs': [
        "if (process.env.NODE_PATH || process.env.NODE_OPTIONS) throw Error('inherited loader settings');",
        `try { await import('${request}'); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }`,
      ].join('\n'),
      'optional.cjs': `try { require('${request}'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }`,
    });
    const peers = new Set([peer]);
    const entries = [
      { specifier: '@trialkit/cases/write', peers },
      { specifier: '@trialkit/cases/optional', peers },
    ];
    return { flat, entries };
  }

  it('uses native missing-peer errors without inherited Node paths or preloads', () => {
    const root = scratch('install-entry-isolation-');
    const { flat, entries } = consumer(root);
    writeFiles(root, {
      'node_modules/unrelated/index.js': '',
      [`host/${peer}/index.js`]: '',
      'preload.mjs': "throw new Error('inherited preload');",
    });
    vi.stubEnv('NODE_PATH', join(root, 'host'));
    vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(join(root, 'preload.mjs')).href}`);
    try {
      const problems = [];
      const report = loadLine(flat, entries, problems);
      expect(problems).toEqual(
        ['import', 'require'].map((kind) =>
          expect.stringContaining(`${kind} of @trialkit/cases/write: Cannot find module '${peer}'`),
        ),
      );
      expect(report).not.toContain('@trialkit/cases/optional');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['require', peer, './index.cjs', 'index.cjs'],
    ['import', peer, { import: './index.mjs' }, 'index.mjs'],
    ['a subpath', `${peer}/part`, { './part': './index.cjs' }, 'index.cjs'],
  ])(
    'rejects an ancestor peer with %s exports before loading an entry',
    (_, request, exports, file) => {
      const root = scratch('install-entry-ancestor-');
      const { flat, entries } = consumer(root, request);
      const host = join(root, 'node_modules', peer);
      writeFiles(host, { 'package.json': JSON.stringify({ exports }), [file]: '' });
      expect(() => loadLine(flat, entries, [])).toThrow(
        `${peer} found at ${realpathSync.native(host)}\nSet VERIFY_SCRATCH_ROOT`,
      );
      expect(existsSync(join(flat, 'entry-executed'))).toBe(false);
    },
  );

  it('rejects a declared ancestor peer with no root export and a dynamic subpath lookup', () => {
    const root = scratch('install-entry-declared-');
    const { flat, entries } = consumer(join(root, 'project'), `${peer}/part`);
    const unscanned = entries.map(({ specifier }) => ({ specifier }));
    const entryExecuted = join(flat, 'entry-executed');
    const problems = [];
    expect(loadLine(flat, unscanned, problems, [peer])).toContain('import ✗, require ✗');
    expect(problems).toHaveLength(2);
    unlinkSync(entryExecuted);

    const host = join(root, 'node_modules', peer);
    writeFiles(host, {
      'package.json': '{"exports":{"./part":"./part.cjs"}}',
      'part.cjs': 'module.exports = 1;\n',
    });
    expect(() => loadLine(flat, unscanned, [], [peer])).toThrow(
      `${peer} found at ${realpathSync.native(host)}`,
    );
    expect(existsSync(entryExecuted)).toBe(false);
  });
});

describe('a cell of the table of compilers', () => {
  const SETTING = { name: 'node16, CommonJS app', type: 'commonjs', moduleResolution: 'node16' };
  const ENTRIES = [
    "import { describeEval } from '@trialkit/node-test';",
    "import { describeEval as describeEvalVitest } from '@trialkit/vitest';",
    "import { defineEval } from '@trialkit/core';",
  ].join('\n');
  const ESM_ERROR = 'entries.ts(2,1): error TS1479: Cannot load this ESM import from CommonJS.';

  /** The cell for a compiler that is a script: `source` plays the part of `tsc`. */
  function run(source, { timeoutMs, setting = SETTING } = {}) {
    const dir = scratch('install-test-');
    writeFiles(dir, { 'tsc.mjs': source, 'entries.ts': `${ENTRIES}\n` });
    const compiler = { name: 'typescript', label: 'TypeScript 9.9.9', bin: join(dir, 'tsc.mjs') };
    const problems = [];
    const result = cell(compiler, setting, dir, problems, timeoutMs);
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

  it.each([
    'entries.ts(3,1)',
    'entries.ts(2,200)',
    'entries.ts(2,0)',
    'other/entries.ts(2,1)',
    'dependency.d.ts(2,1)',
    'emit.ts(2,1)',
    undefined,
  ])('does not admit TS1479 at %s', (location) => {
    const diagnostic = `${location ? `${location}: ` : ''}error TS1479: Cannot import trialkit.`;
    const { result, problems } = run(
      `console.log(${JSON.stringify(diagnostic)}); process.exit(2);`,
    );
    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(location ?? 'TS1479');
  });

  it.each([{ type: 'module' }, { moduleResolution: 'node10' }])(
    'does not admit TS1479 outside CommonJS Node16/NodeNext: %j',
    (override) => {
      const { result, problems } = run(printsTheEsmError('process.exit(2);'), {
        setting: { ...SETTING, ...override },
      });
      expect(result).toBe('✗');
      expect(problems[0]).toContain('entries.ts(2,1)');
    },
  );

  it('accepts real TS 5.4 diagnostics for ESM-only imports but not a dual export mutation', () => {
    const dir = scratch('install-node16-');
    const manifest = 'node_modules/@trialkit/studio/package.json';
    const exports = {
      '.': './index.d.mts',
      './draft': { import: './draft.d.mts', require: './draft.d.cts' },
    };
    writeFiles(dir, {
      'package.json': '{"type":"commonjs"}',
      'tsconfig.json': '{"compilerOptions":{"module":"Node16","types":[]},"files":["entries.ts"]}',
      'entries.ts': [
        'import {',
        '  studio',
        "} from '@trialkit/studio';",
        "import { studioDraft } from '@trialkit/studio/draft';",
        "import { describeEval } from '@trialkit/vitest';",
        'void [studio, studioDraft, describeEval];',
      ].join('\n'),
      [manifest]: JSON.stringify({ exports }),
      'node_modules/@trialkit/studio/index.d.mts': 'export declare const studio: number;',
      'node_modules/@trialkit/studio/draft.d.mts': 'export declare const studioDraft: number;',
      'node_modules/@trialkit/studio/draft.d.cts': 'export declare const studioDraft: number;',
      'node_modules/@trialkit/vitest/package.json': '{"exports":"./index.d.mts"}',
      'node_modules/@trialkit/vitest/index.d.mts': 'export declare const describeEval: number;',
    });
    const compiler = findCompilers().find(({ name }) => name === 'typescript-5.4');
    const problems = [];
    expect(cell(compiler, SETTING, dir, problems), problems.join('\n')).toBe('✓ (2 × TS1479)');

    exports['./draft'] = './draft.d.mts';
    writeFiles(dir, { [manifest]: JSON.stringify({ exports }) });
    expect(cell(compiler, SETTING, dir, problems)).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/entries\.ts\(4,\d+\) TS1479:/);
  });

  // tsc ends with the exit code 1 or 2 when it finds errors. A compiler that ends in another way has
  // checked nothing, whatever it printed before it ended.
  const printsTheEsmError = (ending) => `console.log(${JSON.stringify(ESM_ERROR)}); ${ending}`;

  it.each([1, 2])('accepts the TS1479 of an ESM-only entry when tsc exits with %i', (code) => {
    const { result, problems } = run(printsTheEsmError(`process.exitCode = ${code};`));

    expect(result).toBe('✓ (1 × TS1479)');
    expect(problems).toEqual([]);
  });

  it.each([134, 3, 137])('fails for the TS1479 of a compiler that exits with %i', (code) => {
    const { result, problems } = run(printsTheEsmError(`process.exitCode = ${code};`));

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`tsc exited with ${code}`);
  });

  // This test is about a real time limit: the compiler prints the error and does not end.
  it('fails for the TS1479 of a compiler that the time limit stops', () => {
    const { result, problems } = run(printsTheEsmError('setTimeout(() => {}, 10_000);'), {
      timeoutMs: 2000,
    });

    expect(result).toBe('✗');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('tsc was stopped (ETIMEDOUT)');
  });

  it('is a dash for a compiler that the setting does not use, and runs nothing', () => {
    const { compiler, dir } = run('process.exit(134);');
    const problems = [];

    expect(cell(compiler, { ...SETTING, compilers: ['other'] }, dir, problems)).toBe('-');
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
  function fixture(evalName, caseId, verdict, trials) {
    const pass = verdict === 'pass';
    return [
      { type: 'RunStarted', evalName },
      { type: 'CaseStarted', caseId },
      ...Array.from({ length: trials }, (_, index) => [
        { type: 'TrialStarted', caseId, trial: index + 1 },
        { type: 'TrialCompleted', caseId, trial: index + 1, outcome: verdict },
      ]).flat(),
      {
        type: 'CaseCompleted',
        caseId,
        outcome: verdict,
        passes: pass ? trials : 0,
        failures: pass ? 0 : trials,
        errors: 0,
      },
      {
        type: 'RunCompleted',
        summary: {
          ok: pass,
          cases: { pass: Number(pass), fail: Number(!pass), error: 0, skip: 0, xfail: 0, xpass: 0 },
        },
      },
    ].map((event) => ({ runId: 'test-run', ...event }));
  }
  const results = (...runs) => {
    const dir = scratch('install-test-');
    runs.forEach((events, index) => {
      writeFiles(join(dir, 'eval-results'), {
        [`run-${index}.jsonl`]: `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
      });
    });
    return join(dir, 'eval-results');
  };

  const pass = fixture('packed pass', 'case', 'pass', 1);
  const init = fixture('example', 'double-charge', 'pass', 3);

  it('accepts complete fixtures, including a quality failure and incidental attachments', () => {
    expect(() => checkConsumerEvents(results(pass), 'node-test', 'pass')).not.toThrow();
    const fail = fixture('packed fail', 'case', 'fail', 1);
    expect(() => checkConsumerEvents(results(fail), 'node-test', 'fail')).not.toThrow();
    const attached = [...init];
    attached.splice(3, 0, { type: 'AttachmentAdded', runId: 'test-run', name: 'note' });
    expect(() => checkInitEvents(results(attached), 'node-test')).not.toThrow();
  });

  it('fail when the runner wrote no results folder, or more than one run', () => {
    const none = join(scratch('install-test-'), 'eval-results');
    const two = results(pass, pass);

    expect(() => checkConsumerEvents(none, 'vitest', 'pass')).toThrow(
      /wrote \[\], expected one run/,
    );
    expect(() => checkConsumerEvents(two, 'vitest', 'pass')).toThrow(/expected one run/);
    expect(() => checkInitEvents(none, 'vitest')).toThrow(/expected one run/);
    expect(() => checkInitEvents(two, 'vitest')).toThrow(/expected one run/);
  });

  it.each([
    ['reversed run boundaries', ([first, ...rest]) => [rest.at(-1), ...rest.slice(0, -1), first]],
    ['no run start', (events) => events.slice(1)],
    ['no case start', (events) => events.toSpliced(1, 1)],
    ['no case completion', (events) => events.toSpliced(-2, 1)],
    ['no trial completion', (events) => events.toSpliced(3, 1)],
    ['a duplicate trial', (events) => events.toSpliced(4, 0, events[3])],
    ['a late trial', (events) => [...events.toSpliced(3, 1), events[3]]],
    ['a wrong trial number', (events) => events.toSpliced(3, 1, { ...events[3], trial: 9 })],
    ['a wrong case id', (events) => events.toSpliced(3, 1, { ...events[3], caseId: 'other' })],
    ['a wrong run id', (events) => events.toSpliced(3, 1, { ...events[3], runId: 'other' })],
    [
      'a wrong trial outcome',
      (events) => events.toSpliced(3, 1, { ...events[3], outcome: 'fail' }),
    ],
    ['a wrong run name', (events) => events.toSpliced(0, 1, { ...events[0], evalName: 'other' })],
    ['wrong case totals', (events) => events.with(-2, { ...events.at(-2), passes: 0 })],
    ['a case error', (events) => events.with(-2, { ...events.at(-2), errors: 1 })],
    [
      'wrong summary totals',
      (events) => events.with(-1, { ...events.at(-1), summary: { ok: true, cases: {} } }),
    ],
    [
      'a failing summary',
      (events) => events.with(-1, { ...events.at(-1), summary: { ok: false } }),
    ],
  ])('rejects %s even when summary ok is plausible', (_name, damage) => {
    expect(() => checkInitEvents(results(damage(init)), 'jest')).toThrow();
    expect(() => checkConsumerEvents(results(damage(pass)), 'jest', 'pass')).toThrow();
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

  it('keeps both supported majors, both unsupported bounds and an absent optional peer', () => {
    expect(MODEL_PEER_CASES).toEqual([
      [undefined, true],
      ['0.91.1', true],
      ['0.137.0', true],
      ['1.0.0', true],
      ['0.91.0', false],
      ['2.0.0', false],
    ]);
  });

  it.each([
    [
      'npm',
      'npm error code ERESOLVE\nnpm error Could not resolve dependency:\nnpm error peerOptional @anthropic-ai/sdk@"^1.0.0" from @trialkit/judge@0.1.0\n',
    ],
    [
      'pnpm',
      '[ERR_PNPM_PEER_DEP_ISSUES] Unmet peer dependencies\n\n✕ unmet peer @anthropic-ai/sdk\n  Installed: 0.91.0\n  Wanted:\n    "^1.0.0":\n      @trialkit/judge@0.1.0\n',
    ],
  ])('requires a genuine %s failure for the tested peer', (manager, stderr) => {
    expect(anthropicPeerConflict(manager, { status: 1, stderr })).toBe(true);
    expect(
      anthropicPeerConflict(manager, { status: 1, stderr: stderr.replaceAll('/sdk', '/other') }),
    ).toBe(false);
    expect(
      anthropicPeerConflict(manager, { status: 1, stderr: stderr.replaceAll('/judge', '/other') }),
    ).toBe(false);
    expect(anthropicPeerConflict(manager, { status: null, code: 'ETIMEDOUT', stderr })).toBe(false);
    expect(anthropicPeerConflict(manager, { status: null, code: 'ENOENT', stderr })).toBe(false);
  });

  it('does not mistake an npm peer in the context for the unresolved dependency', () => {
    const stderr = [
      'npm error code ERESOLVE',
      'npm error peerOptional @anthropic-ai/sdk@"^1.0.0" from @trialkit/judge@0.1.0',
      'npm error Could not resolve dependency:',
      'npm error peer other@"^1.0.0" from another-package@2.0.0',
    ].join('\n');
    expect(anthropicPeerConflict('npm', { status: 1, stderr })).toBe(false);
  });

  it('fails if an incompatible 0.x SDK is admitted', { timeout: 0 }, () => {
    const root = scratch('model-peers-');
    const [judge, core] = packages(root, '>=0.0.0 <3.0.0');
    expect(() => checkModelPeer(root, judge, core, 'npm', '0.91.0', false)).toThrow(
      'should fail strict peer resolution',
    );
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
