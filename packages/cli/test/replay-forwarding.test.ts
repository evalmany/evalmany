import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { project } from '../src/commands/init/detect.js';
import type { PackageManager, Runner } from '../src/commands/init/options.js';
import { workflow } from '../src/commands/init/workflow.js';

const rows = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/init/replay-commands.json', import.meta.url),
    'utf8',
  ),
) as { pm: PackageManager; runner: Runner; command: string }[];
const folders: string[] = [];
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});
function replay(row: (typeof rows)[number]) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-replay-flags-'));
  folders.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { eval: 'node probe.cjs' } }));
  writeFileSync(
    join(dir, 'probe.cjs'),
    "require('node:fs').writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));\n",
  );
  const model = parse(
    workflow(
      project(dir),
      row.pm,
      join(dir, '.github/workflows/trialkit.yml'),
      '0'.repeat(40),
      row.runner,
    ),
  ) as { jobs: { compare: { steps: { name?: string; run: string }[] } } };
  const step = model.jobs.compare.steps.find((entry) => entry.name === 'Replay the head evals');
  if (!step) throw new Error('missing head replay');
  return { dir, step };
}
function replayCommand(script: string | undefined) {
  const suffix = ' || status=$?';
  return script
    ?.split('\n')
    .find((line) => line.endsWith(suffix))
    ?.trim()
    .slice(0, -suffix.length);
}

it.each(rows)('pins $pm $runner reporter command', (row) => {
  const { step } = replay(row);
  expect(replayCommand(step.run)).toBe(row.command);
});
it.each(rows.filter((row) => row.pm === 'npm' || row.pm === 'pnpm'))(
  'forwards $pm $runner flags to the runner',
  (row) => {
    const { dir, step } = replay(row);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', step.run], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        RUNNER_TEMP: dir.replaceAll('\\', '/'),
        GITHUB_OUTPUT: join(dir, 'outputs.txt').replaceAll('\\', '/'),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const args = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8')) as string[];
    expect(args).toEqual([
      row.runner === 'vitest' ? '--reporter=json' : '--json',
      expect.stringMatching(/^--outputFile=.*head-replay\.json$/),
    ]);
  },
);

const workflowByCase = JSON.parse(
  readFileSync(new URL('init/workflows.json', import.meta.url), 'utf8'),
) as Record<string, { representative: string } | null>;

it.each(rows)('pins the generated $pm $runner golden command', (row) => {
  const id = `${row.runner}-fake${row.pm === 'npm' ? '' : `-${row.pm}`}`;
  const entry = workflowByCase[id];
  if (!entry) throw new Error(`missing workflow mapping for ${id}`);
  const text = readFileSync(
    new URL(`init/workflows/${entry.representative}.yml`, import.meta.url),
    'utf8',
  );
  const model = parse(text) as { jobs: { compare: { steps: { name?: string; run: string }[] } } };
  const step = model.jobs.compare.steps.find(
    (candidate) => candidate.name === 'Replay the head evals',
  );
  expect(replayCommand(step?.run)).toBe(row.command);
});
