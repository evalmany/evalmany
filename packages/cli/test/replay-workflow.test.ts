import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { parse } from 'yaml';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = new URL('../../../spec/fixtures/', import.meta.url);
const scenarios = JSON.parse(
  readFileSync(new URL('init/fatal-base-replay.json', fixtures), 'utf8'),
) as { name: string; exit: number; failed: boolean }[];
const rows = scenarios.flatMap((row) =>
  (['typescript', 'python'] as const).map((language) => ({ ...row, language })),
);
const seed = readFileSync(new URL('cli/replay-reports/passed.jsonl', fixtures), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const folders: string[] = [];
let python = '';
beforeAll(() => {
  const result = spawnSync(
    'uv',
    ['run', '--no-sync', 'python', '-c', 'import sys; print(sys.executable)'],
    { cwd: repo, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  python = result.stdout.trim().replaceAll('\\', '/');
});
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function history(dir: string, side: string, names: string[]) {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const events = seed.map((event) => ({
      ...event,
      runId: `${side}-${name}`,
      ...(event['type'] === 'RunStarted' ? { evalName: name } : {}),
    }));
    writeFileSync(
      join(dir, `${name}.jsonl`),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
  }
}
function nativeReport(dir: string, name: string, names: string[], language: string) {
  if (language === 'python') {
    const source = join(dir, `${name.replaceAll('-', '_')}.py`);
    const path = join(dir, `${name}.xml`);
    writeFileSync(source, names.map((id) => `def test_${id}():\n    pass\n`).join('\n'));
    const result = spawnSync(
      python,
      ['-m', 'pytest', source, '-q', '-p', 'no:xdist', '-p', 'no:asyncio', `--junitxml=${path}`],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return path;
  }
  const source = join(dir, `${name}.test.cjs`);
  writeFileSync(source, names.map((id) => `require('node:test')('${id}',()=>{});`).join('\n'));
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', source], {
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  const path = join(dir, `${name}.tap`);
  writeFileSync(path, result.stdout);
  return path;
}
it.each(rows)('$language workflow: $name', (row) => {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-compare-replay-'));
  folders.push(dir);
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, 'package.json'), '{}');
  const entry = join(dir, 'cli.mjs');
  writeFileSync(
    entry,
    'import {main} from ' +
      JSON.stringify(new URL('../dist/esm/cli.js', import.meta.url).href) +
      ';process.exitCode=await main(process.argv.slice(2));\n',
  );
  const args = ['init', '--yes', '--dir', dir];
  const command = row.language === 'typescript' ? process.execPath : python;
  const argv =
    row.language === 'typescript'
      ? [entry, ...args, '--runner', 'node-test', '--pm', 'npm']
      : [
          '-c',
          'import sys; from trialkit.cli import main; sys.exit(main(sys.argv[1:]))',
          ...args,
          '--pm',
          'uv',
        ];
  const initialized = spawnSync(command, argv, { cwd: repo, encoding: 'utf8' });
  expect(initialized.status, initialized.stderr).toBe(0);
  const model = parse(readFileSync(join(dir, '.github/workflows/trialkit.yml'), 'utf8')) as {
    jobs: { compare: { steps: { name?: string; run: string; env?: Record<string, string> }[] } };
  };
  const step = model.jobs.compare.steps.find(
    (candidate) => candidate.name === 'Compare with the base',
  );
  if (!step) throw new Error('missing generated compare step');
  history(join(dir, 'eval-results'), 'head', ['A', 'B']);
  history(join(dir, '.trialkit-base/eval-results'), 'base', ['A']);
  nativeReport(dir, 'head-replay', ['A', 'B'], row.language);
  const baseReport = nativeReport(dir, 'base-replay', ['A'], row.language);
  writeFileSync(
    join(dir, 'base-replay-status.json'),
    JSON.stringify({ runner: 'node-test', report: baseReport, exitCode: row.exit }),
  );
  const script =
    'npm() { shift 3; "$TRIALKIT_TEST_NODE" "$TRIALKIT_TEST_ENTRY" "$@"; }\nuvx() { shift; "$TRIALKIT_TEST_PYTHON" -c \'import sys; from trialkit.cli import main; sys.exit(main(sys.argv[1:]))\' "$@"; }\n' +
    step.run;
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      ...step.env,
      BASE: 'success',
      FIRST: 'false',
      HEAD_EXIT: '0',
      BASE_EXIT: String(row.exit),
      ALLOW_DATASET_CHANGE: 'false',
      RUNNER_TEMP: dir.replaceAll('\\', '/'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md').replaceAll('\\', '/'),
      TRIALKIT_TEST_NODE: process.execPath.replaceAll('\\', '/'),
      TRIALKIT_TEST_ENTRY: entry.replaceAll('\\', '/'),
      TRIALKIT_TEST_PYTHON: python,
    },
  });
  expect(result.status, result.stderr).toBe(row.failed ? 1 : 0);
  const text = readFileSync(join(dir, 'comparison.md'), 'utf8');
  expect(text).toContain('Total coverage:');
  expect(text).toContain('no run in base');
  expect(text.includes('Runner failure: the base replay')).toBe(row.failed);
  expect(readFileSync(join(dir, 'summary.md'), 'utf8')).toContain(text.trim());
  if (row.failed)
    expect(text.indexOf('Runner failure')).toBeGreaterThan(text.indexOf('Total coverage:'));
});
