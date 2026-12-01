import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { main } from '../src/cli.js';
import { project } from '../src/commands/init/detect.js';
import type { Runner } from '../src/commands/init/options.js';
import { workflow } from '../src/commands/init/workflow.js';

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
  const script = runner === 'node-test' ? 'node --test probe.test.cjs' : 'node probe.cjs';
  return { scripts: { eval: script }, devDependencies };
}
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
it.each(rows)('replays base $base independently of head $head', async (row) => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-base-runner-'));
  folders.push(dir);
  const head = join(dir, row.project ?? '.');
  const base = join(dir, '.trialkit-base', row.project ?? '.');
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
    '#!/bin/sh\nif [ "$1" = exec ]; then shift 3; exec "$TRIALKIT_TEST_NODE" "$TRIALKIT_TEST_ENTRY" "$@"; fi\nexec "$TRIALKIT_TEST_NPM" "$@"\n',
  );
  chmodSync(launcher, 0o755);
  const model = parse(
    workflow(
      project(head),
      'npm',
      join(dir, '.github/workflows/trialkit.yml'),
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
    TRIALKIT_TEST_NODE: process.execPath.replaceAll('\\', '/'),
    TRIALKIT_TEST_ENTRY: entry.replaceAll('\\', '/'),
    TRIALKIT_TEST_NPM: npm,
    EXPECTED_FLAG: Object.hasOwn(flags, row.base) ? flags[row.base] : '',
    NATIVE_REPORT: captured
      ? fileURLToPath(new URL(`cli/replay-reports/${captured.report}`, root))
      : '',
  };
  const replay = spawnSync('bash', ['--noprofile', '--norc', '-c', step.run], {
    cwd: resolve(dir, step['working-directory']),
    env,
    encoding: 'utf8',
    timeout: 20000,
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
    expect(record.report).toMatch(row.base === 'node-test' ? /\.tap$/ : /\.json$/);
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
    expect(stderr).toContain('.trialkit-base');
    expect(readFileSync(output, 'utf8')).toContain('Runner failure');
  }
});
