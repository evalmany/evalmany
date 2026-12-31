import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { main } from '../src/cli.js';
import { project } from '../src/commands/init/detect.js';
import { evalTemplate } from '../src/commands/init/eval-template.js';
import type { Runner } from '../src/commands/init/options.js';
import { scripts } from '../src/commands/init/plan.js';
import { workflow } from '../src/commands/init/workflow.js';
import { readHistory } from '../src/index.js';

// A hang guard, not a speed bound: a cold Jest start takes over 20 s under full-gate load on Windows.
const CHILD_TIMEOUT_MS = 120_000;

const root = new URL('../../../spec/fixtures/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('init/base-replay-runners.json', root), 'utf8')) as {
  head: Runner;
  base: string;
  exit: number;
  cause?: string;
  project?: string;
}[];
const native = JSON.parse(readFileSync(new URL('cli/replay-reports/cases.json', root), 'utf8')) as {
  runner: string;
  kind: string;
  report: string;
}[];
const flags: Record<string, string> = { vitest: '--reporter=json', jest: '--json' };

function baseManifest(runner: string) {
  const devDependencies: Record<string, string> = {};
  if (runner === 'vitest' || runner === 'ambiguous') devDependencies['vitest'] = '5.0.5';
  if (runner === 'jest' || runner === 'ambiguous') devDependencies['jest'] = '30.0.0';
  const script =
    runner === 'node-test'
      ? `node -e "require('node:fs').mkdirSync('eval-results',{recursive:true})" && node --test --test-reporter=tap --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination=eval-results/node-test.tap probe.test.cjs`
      : 'node probe.cjs';
  return { scripts: { eval: script }, devDependencies };
}
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
it.each(rows)('replays base $base independently of head $head', async (row) => {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-base-runner-'));
  folders.push(dir);
  const head = join(dir, row.project ?? '.');
  const base = join(dir, '.evalmany-base', row.project ?? '.');
  const bin = join(dir, 'bin');
  mkdirSync(join(dir, '.git'));
  mkdirSync(head, { recursive: true });
  mkdirSync(base, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(head, 'package.json'), '{}');
  writeFileSync(join(base, 'package.json'), JSON.stringify(baseManifest(row.base)));
  writeFileSync(join(base, 'probe.test.cjs'), "require('node:test')('A',()=>{});\n");
  writeFileSync(
    join(base, 'probe.cjs'),
    "const fs=require('node:fs');const args=process.argv.slice(2);if(process.env.EXPECTED_FLAG){if(args[0]!==process.env.EXPECTED_FLAG||!args[1]?.startsWith('--outputFile='))throw new Error('incorrect runner flags: '+JSON.stringify(args));fs.copyFileSync(process.env.NATIVE_REPORT,args[1].slice('--outputFile='.length));process.exitCode=1;}\n",
  );
  const entry = join(dir, 'cli.mjs');
  writeFileSync(
    entry,
    'import {main} from ' +
      JSON.stringify(new URL('../dist/esm/cli.js', import.meta.url).href) +
      ';process.exitCode=await main(process.argv.slice(2));\n',
  );
  const npm = spawnSync('bash', ['--noprofile', '--norc', '-c', 'command -v npm'], {
    encoding: 'utf8',
  })
    .stdout.trim()
    .replaceAll('\\', '/');
  expect(npm).not.toBe('');
  const launcher = join(bin, 'npm');
  writeFileSync(
    launcher,
    '#!/bin/sh\nif [ "$1" = exec ]; then shift 3; exec "$EVALMANY_TEST_NODE" "$EVALMANY_TEST_ENTRY" "$@"; fi\nexec "$EVALMANY_TEST_NPM" "$@"\n',
  );
  chmodSync(launcher, 0o755);
  const model = parse(
    workflow(
      project(head),
      'npm',
      join(dir, '.github/workflows/evalmany.yml'),
      '0'.repeat(40),
      row.head,
    ),
  ) as {
    jobs: {
      compare: {
        steps: {
          name?: string;
          run: string;
          env?: Record<string, string>;
          'working-directory': string;
        }[];
      };
    };
  };
  const step = model.jobs.compare.steps.find(
    (candidate) => candidate.name === 'Replay the base evals',
  );
  if (!step) throw new Error('missing base replay step');
  const captured = native.find(
    (item) => item.runner === row.base && item.kind === 'ordinary-failure',
  );
  const env = {
    ...process.env,
    ...step.env,
    PATH: bin + delimiter + (process.env['PATH'] ?? ''),
    RUNNER_TEMP: dir.replaceAll('\\', '/'),
    GITHUB_OUTPUT: join(dir, 'outputs.txt').replaceAll('\\', '/'),
    EVALMANY_TEST_NODE: process.execPath.replaceAll('\\', '/'),
    EVALMANY_TEST_ENTRY: entry.replaceAll('\\', '/'),
    EVALMANY_TEST_NPM: npm,
    EXPECTED_FLAG: Object.hasOwn(flags, row.base) ? flags[row.base] : '',
    NATIVE_REPORT: captured
      ? fileURLToPath(new URL(`cli/replay-reports/${captured.report}`, root))
      : '',
  };
  const replay = spawnSync('bash', ['--noprofile', '--norc', '-c', step.run], {
    cwd: resolve(dir, step['working-directory']),
    env,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });
  expect(replay.status, replay.stderr).toBe(row.exit);
  const metadata = join(dir, 'base-replay-status.json');
  const record = JSON.parse(readFileSync(metadata, 'utf8')) as {
    runner?: string;
    exitCode: number;
    report?: string;
    error?: string;
  };
  expect(record.exitCode).toBe(row.exit);
  if (!row.cause) {
    expect(record.runner).toBe(row.base);
    expect(record.report).toMatch(
      row.base === 'node-test' ? /eval-results[/\\]node-test\.tap$/ : /\.json$/,
    );
    if (row.base === 'node-test') expect(replay.stdout).toContain('TAP version 13');
  }
  const output = join(dir, 'comparison.md');
  writeFileSync(output, 'Comparison first.\n');
  let stderr = '';
  const history = fileURLToPath(
    new URL(
      row.exit === 1 ? 'cli/replay-reports/failed.jsonl' : 'cli/replay-reports/passed.jsonl',
      root,
    ),
  );
  const code = await main(
    ['_check-replay', 'recorded', String(row.exit), metadata, history, 'base', output],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.cause ? 1 : 0);
  if (row.cause) {
    expect(stderr).toContain(row.cause);
    expect(stderr).toContain('.evalmany-base');
    expect(readFileSync(output, 'utf8')).toContain('Runner failure');
  }
});

it.each([false, true])(
  'checks the generated npm replay with npm node-options and posteval failure=%s',
  async (posteval) => {
    const dir = mkdtempSync(join(tmpdir(), 'evalmany-posteval-'));
    folders.push(dir);
    mkdirSync(join(dir, 'evals'));
    writeFileSync(join(dir, '.npmrc'), 'node-options=--enable-source-maps\n');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        type: 'module',
        scripts: {
          ...scripts('node-test', 'mjs', 'module'),
          ...(posteval ? { posteval: 'node -e "process.exitCode=1"' } : {}),
        },
      }),
    );
    const source = evalTemplate({
      runner: 'node-test',
      model: 'fake',
      replay: true,
      syntax: 'mjs',
      moduleType: 'module',
    }).replace(
      '@evalmany/node-test',
      new URL('../../node-test/dist/esm/index.js', import.meta.url).href,
    );
    writeFileSync(
      join(dir, 'evals/probe.test.mjs'),
      `if (!process.sourceMapsEnabled) throw new Error('npm node-options did not reach the runner');\n${source}`,
    );
    const model = parse(
      workflow(
        project(dir),
        'npm',
        join(dir, '.github/workflows/evalmany.yml'),
        '0'.repeat(40),
        'node-test',
      ),
    );
    const step = model.jobs.compare.steps.find(
      (item: { name?: string }) => item.name === 'Replay the head evals',
    );
    const replay = spawnSync('bash', ['--noprofile', '--norc', '-c', step.run], {
      cwd: dir,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      env: {
        ...process.env,
        RUNNER_TEMP: dir.replaceAll('\\', '/'),
        GITHUB_OUTPUT: join(dir, 'outputs.txt').replaceAll('\\', '/'),
      },
    });
    expect(replay.status, replay.stdout + replay.stderr).toBe(posteval ? 1 : 0);
    expect(replay.stdout).toContain('routes-billing');
    expect(replay.stdout).not.toContain('TAP version 13');
    const report = join(dir, 'eval-results/node-test.tap');
    expect(readFileSync(report, 'utf8')).toContain('# fail 0');
    expect(
      await main(
        [
          '_check-replay',
          'node-test',
          String(replay.status),
          report,
          join(dir, 'eval-results'),
          'head',
          join(dir, 'comparison.md'),
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(posteval ? 1 : 0);
  },
);

it.each(['head', 'base'])(
  'does not compare an older recording from the %s checkout',
  (staleSide) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-stale-replay-')));
    folders.push(dir);
    const base = join(dir, '.evalmany-base');
    for (const [side, cwd] of [
      ['head', dir],
      ['base', base],
    ] as const) {
      mkdirSync(join(cwd, 'evals'), { recursive: true });
      writeFileSync(
        join(cwd, 'package.json'),
        JSON.stringify({
          scripts: scripts('node-test', 'mjs', 'module'),
        }),
      );
      writeFileSync(
        join(cwd, 'evals/probe.test.mjs'),
        `
import assert from 'node:assert/strict';
import { jsonlFile } from ${JSON.stringify(new URL('../../core/dist/esm/node/index.js', import.meta.url).href)};
import { describeEval } from ${JSON.stringify(new URL('../../node-test/dist/esm/index.js', import.meta.url).href)};
const passA = process.env.EVALMANY_TEST_RECORDING === 'old' ? ${side === 'base'} : ${side === 'head'};
const reporters = process.env.EVALMANY_TEST_RECORDING === 'redirected' ? [jsonlFile({dir: 'fresh'})] : undefined;
describeEval('gate', { task: (id) => id === 'A' ? passA : !passA, reporters }, (it) => {
  for (const id of ['A', 'B']) {
    it(id, { tags: ['regression'] }, async ({ run }) => assert.equal(await run(id), true));
  }
});
`,
      );
    }
    const model = parse(
      workflow(
        project(dir),
        'npm',
        join(dir, '.github/workflows/evalmany.yml'),
        '0'.repeat(40),
        'node-test',
      ),
    );
    const entry = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
    const output = join(dir, 'step-output');
    const stale = staleSide === 'head' ? dir : base;
    const seed = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', 'evals/probe.test.mjs'],
      {
        cwd: stale,
        env: { ...process.env, EVALMANY_TEST_RECORDING: 'old' },
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    expect(seed.status, seed.stdout + seed.stderr).toBe(1);
    expect(seed.stdout).toContain('# fail 1');
    const env: NodeJS.ProcessEnv = {
      EVALMANY_TEST_NODE: process.execPath.replaceAll('\\', '/'),
      EVALMANY_TEST_ENTRY: entry.replaceAll('\\', '/'),
      BASE: 'success',
      FIRST: 'false',
      ALLOW_DATASET_CHANGE: 'false',
      RUNNER_TEMP: dir.replaceAll('\\', '/'),
      GITHUB_OUTPUT: output.replaceAll('\\', '/'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md').replaceAll('\\', '/'),
    };
    function step(name: string) {
      const script = model.jobs.compare.steps.find((item: { name?: string }) => item.name === name);
      const launcher =
        'npm() { if [ "$1" = exec ]; then shift 3; "$EVALMANY_TEST_NODE" "$EVALMANY_TEST_ENTRY" "$@"; else command npm "$@"; fi; }\n';
      rmSync(output, { force: true });
      return spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', launcher + script.run], {
        cwd: resolve(dir, script['working-directory']),
        env: { ...process.env, ...script.env, ...env },
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
    }
    for (const side of ['head', 'base']) {
      env['EVALMANY_TEST_RECORDING'] = side === staleSide ? 'redirected' : '';
      const replay = step(`Replay the ${side} evals`);
      expect(replay.status, replay.stdout + replay.stderr).toBe(1);
      const receipt = existsSync(output) ? readFileSync(output, 'utf8').trim() : '';
      if (side !== staleSide) expect(receipt).toBe('exit_code=1');
      env[`${side.toUpperCase()}_EXIT`] = receipt.replace(/^exit_code=/, '');
    }
    const gate = step('Compare with the base');
    expect(gate.status, gate.stderr).toBe(1);
    const receipt = readFileSync(output, 'utf8').trim();
    const report = readFileSync(receipt.replace(/^comparison=/, ''), 'utf8');
    expect(report).toMatch(new RegExp(`Not compared: .*${staleSide}`));
    expect(report).not.toContain('gate passed');
  },
);

const jsonReplays = [
  ...(['jest', 'vitest'] as const).flatMap((runner) =>
    [
      { quality: true, xpass: false, hook: '', failureMessages: [1] },
      { quality: true, xpass: false, hook: 'quality', failureMessages: [2] },
      { quality: false, xpass: true, hook: '', failureMessages: [0] },
      { quality: true, xpass: true, hook: '', failureMessages: [1, 0] },
      { quality: true, xpass: true, hook: 'xpass', failureMessages: [1, 1] },
    ].map((row) => ({ ...row, runner, snapshot: '' as const })),
  ),
  ...(['unchecked', 'orphan'] as const).map((snapshot) => ({
    runner: 'jest',
    quality: true,
    xpass: false,
    hook: '',
    failureMessages: [1],
    snapshot,
  })),
];
it.each(jsonReplays)(
  'checks real $runner replay with quality=$quality xpass=$xpass hook=$hook snapshot=$snapshot',
  async ({ runner, quality, xpass, hook, failureMessages, snapshot }) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `evalmany-${runner}-replay-`)));
    folders.push(dir);
    const jest = runner === 'jest';
    const adapter = jest
      ? `const { describeEval } = require(${JSON.stringify(fileURLToPath(new URL('../../jest/dist/cjs/index.js', import.meta.url)))});`
      : `import { describeEval } from ${JSON.stringify(new URL('../../vitest/dist/esm/index.js', import.meta.url).href)};`;
    if (snapshot) {
      const folder = join(dir, '__snapshots__');
      mkdirSync(folder);
      const files = { orphan: 'removed.test.cjs', unchecked: 'probe.test.cjs' };
      writeFileSync(
        join(folder, `${files[snapshot]}.snap`),
        '// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing\n\nexports[`removed case 1`] = `"expected"`;\n',
      );
    }
    const ordinary = quality
      ? `describe('quality', () => {
  describeEval('probe', { task: (input) => input }, (it) => {
    it('A', async ({ run }) => { expect(await run('input')).toBe('expected'); });
  });
  ${hook === 'quality' ? "afterEach(() => { throw new Error('cleanup failed'); });" : ''}
});`
      : '';
    const expected = xpass
      ? `describe('expected', () => {
  describeEval('expected', { task: (input) => input }, (it) => {
    it('B', { xfail: 'old bug' }, async ({ run }) => { expect(await run('input')).toBe('input'); });
  });
  ${hook === 'xpass' ? "afterEach(() => { throw new Error('cleanup failed'); });" : ''}
});`
      : '';
    writeFileSync(
      join(dir, jest ? 'probe.test.cjs' : 'probe.test.mjs'),
      `${adapter}\n${ordinary}\n${expected}\n`,
    );
    const report = join(dir, 'replay.json');
    const args = jest
      ? [
          fileURLToPath(new URL('../../jest/node_modules/jest/bin/jest.js', import.meta.url)),
          '--ci',
          '--runInBand',
          '--no-cache',
          '--config',
          '{}',
          '--json',
          '--outputFile',
          report,
        ]
      : [
          fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url)),
          'run',
          '--globals',
          '--maxWorkers=1',
          '--reporter=json',
          `--outputFile=${report}`,
        ];
    const result = spawnSync(process.execPath, args, {
      cwd: dir,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
    });
    const exit = Number(quality);
    expect(result.status, result.stdout + result.stderr).toBe(exit);
    const receipt = JSON.parse(readFileSync(report, 'utf8'));
    expect(receipt.numTotalTests).toBe(failureMessages.length);
    expect(receipt.numFailedTests).toBe(failureMessages.filter((count) => count > 0).length);
    if (jest) {
      expect(receipt.numRuntimeErrorTestSuites).toBe(0);
      expect(receipt.snapshot).toMatchObject({
        failure: snapshot !== '',
        unchecked: Number(snapshot === 'unchecked'),
        filesRemoved: Number(snapshot === 'orphan'),
      });
    }
    expect(
      receipt.testResults[0].assertionResults.map(
        (test: { failureMessages?: string[] }) => test.failureMessages?.length ?? 0,
      ),
    ).toEqual(failureMessages);
    const results = join(dir, 'eval-results');
    const history = await readHistory([results]);
    expect(history.warnings).toEqual([]);
    expect(history.runs.every((run) => run.completed)).toBe(true);
    expect(history.runs.flatMap((run) => run.cases.map((item) => item.outcome)).sort()).toEqual([
      ...(quality ? ['fail'] : []),
      ...(xpass ? ['xpass'] : []),
    ]);
    const output = join(dir, 'comparison.md');
    writeFileSync(output, 'Comparison first.\n');
    const blocked = hook !== '' || snapshot !== '';
    expect(
      await main(['_check-replay', runner, String(exit), report, results, 'base', output], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(Number(blocked));
    expect(readFileSync(output, 'utf8').includes('Runner failure')).toBe(blocked);
  },
);
