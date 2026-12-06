import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { readHistory } from '../src/index.js';

const fixtures = new URL('../../../spec/fixtures/cli/replay-reports/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('cases.json', fixtures), 'utf8')) as {
  runner: string;
  version: string;
  kind: string;
  exitCode: number;
  report: string;
  history?: string;
  accepted: boolean;
}[];
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it.each(rows)('checks $runner@$version $kind before accepting replay', async (row) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
  folders.push(folder);
  const output = join(folder, 'comparison.md');
  writeFileSync(output, 'Comparison first.\n');
  const history = new URL(
    row.history ?? (row.accepted ? 'failed.jsonl' : 'passed.jsonl'),
    fixtures,
  );
  let stderr = '';
  const code = await main(
    [
      '_check-replay',
      row.runner,
      String(row.exitCode),
      fileURLToPath(new URL(row.report, fixtures)),
      fileURLToPath(history),
      'base',
      output,
    ],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.accepted ? 0 : 1);
  const outputText = readFileSync(output, 'utf8');
  expect(outputText.startsWith('Comparison first.\n')).toBe(true);
  expect(outputText.includes('Runner failure')).toBe(!row.accepted);
});

it.each([
  { history: 'failed.jsonl', warning: '', code: 0 },
  { history: 'dropped-case.jsonl', warning: '; skipped', code: 1 },
  { history: 'duplicate-case.jsonl', warning: 'duplicate case result', code: 1 },
  { history: 'optional-spans.jsonl', warning: '; spans omitted', code: 0 },
])('checks the replay history for lost records: $history', async ({ history, warning, code }) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
  folders.push(folder);
  const output = join(folder, 'comparison.md');
  writeFileSync(output, 'Comparison first.\n');
  const path = fileURLToPath(new URL(history, fixtures));
  const result = await readHistory([path]);
  if (history === 'duplicate-case.jsonl') expect(result.runs).toEqual([]);
  else {
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.completed).toBe(true);
    expect(result.runs[0]?.cases.map((item) => item.caseId)).toEqual(['A']);
  }
  if (warning) expect(result.warnings.join('\n')).toContain(warning);
  else expect(result.warnings).toEqual([]);
  const report = fileURLToPath(new URL('node-test-22.23.4-ordinary-failure.tap', fixtures));
  expect(
    await main(['_check-replay', 'node-test', '1', report, path, 'base', output], {
      stdout: () => {},
      stderr: () => {},
    }),
  ).toBe(code);
  const text = readFileSync(output, 'utf8');
  expect(text.startsWith('Comparison first.\n')).toBe(true);
  expect(text.includes('Runner failure')).toBe(code === 1);
});

it('requires a recorded case even on exit 0', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
  folders.push(folder);
  const report = join(folder, 'replay.tap');
  writeFileSync(
    report,
    'TAP version 13\n1..0\n# tests 0\n# fail 0\n# cancelled 0\n# duration_ms 1\n',
  );
  const history = fileURLToPath(new URL('no-cases.jsonl', fixtures));
  const output = join(folder, 'comparison.md');
  expect(
    await main(['_check-replay', 'node-test', '0', report, history, 'base', output], {
      stdout: () => {},
      stderr: () => {},
    }),
  ).toBe(1);
  expect(readFileSync(output, 'utf8')).toContain('Runner failure');
});

it.each(['vitest', 'jest', 'node-test'])(
  'refuses a missing or truncated %s report',
  async (runner) => {
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
    folders.push(folder);
    const report = join(folder, 'report');
    const history = fileURLToPath(new URL('failed.jsonl', fixtures));
    for (const content of [undefined, '{"testResults": [']) {
      if (content !== undefined) writeFileSync(report, content);
      const output = join(folder, 'comparison.md');
      const exit = runner === 'node-test' && content === undefined ? '7' : '1';
      expect(
        await main(['_check-replay', runner, exit, report, history, 'base', output], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).toBe(1);
      const notice = readFileSync(output, 'utf8');
      expect(notice).toContain('Runner failure');
      if (runner === 'node-test' && content === undefined) {
        expect(notice).toContain(
          '--test-reporter=tap --test-reporter-destination=eval-results/node-test.tap',
        );
      }
    }
  },
);

it('directs pytest replays to the Python CLI instead of bypassing the report', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
  folders.push(folder);
  const history = fileURLToPath(new URL('failed.jsonl', fixtures));
  let stderr = '';
  const code = await main(
    ['_check-replay', 'pytest', '1', '-', history, 'base', join(folder, 'comparison.md')],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code).toBe(2);
  expect(stderr).toContain('pytest replay uses the Python CLI');
});

it('requires recorded failure evidence to explain a nonzero script exit', async () => {
  const cases: { runner: string; exitCode: number; accepted: boolean }[] = JSON.parse(
    readFileSync(new URL('exit-evidence.json', fixtures), 'utf8'),
  );
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-exit-evidence-'));
  folders.push(folder);
  for (const row of cases) {
    const report = join(folder, 'report');
    writeFileSync(
      report,
      row.runner === 'node-test'
        ? 'TAP version 13\nok 1 - A\n1..1\n# tests 1\n# fail 0\n# cancelled 0\n# duration_ms 1\n'
        : JSON.stringify({
            numTotalTests: 1,
            numFailedTests: 0,
            numPendingTestSuites: 0,
            numRuntimeErrorTestSuites: 0,
            snapshot: { unchecked: 0, filesRemoved: 0 },
            testResults: [
              { status: 'passed', message: '', assertionResults: [{ status: 'passed' }] },
            ],
          }),
    );
    const output = join(folder, 'comparison.md');
    expect(
      await main(
        [
          '_check-replay',
          row.runner,
          String(row.exitCode),
          report,
          fileURLToPath(new URL('passed.jsonl', fixtures)),
          'head',
          output,
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
      row.runner,
    ).toBe(row.accepted ? 0 : 1);
  }
});

it.each(['vitest', 'jest', 'node-test'])(
  'checks terminal outcomes, not individual attempts, for %s replay',
  async (runner) => {
    const cases: { history: string; tests: number; failed: number; accepted: boolean }[] =
      JSON.parse(readFileSync(new URL('quality-exits.json', fixtures), 'utf8'));
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-quality-exit-'));
    folders.push(folder);
    for (const row of cases) {
      const history = await readHistory([fileURLToPath(new URL(row.history, fixtures))]);
      expect(history.warnings).toEqual([]);
      expect(history.runs).toHaveLength(1);
      if (row.history === 'infrastructure-base.jsonl') {
        expect(history.runs[0]?.cases.map((item) => item.outcome)).toEqual(['error', 'pass']);
        expect(history.runs[0]?.cases[0]?.error?.errorClass).toBe('infrastructure');
      }
      const report = join(folder, 'report');
      const results = Array.from({ length: row.tests }, (_, index) => ({
        status: index < row.failed ? 'failed' : 'passed',
        failureMessages: index < row.failed ? ['recorded failure'] : [],
      }));
      writeFileSync(
        report,
        runner === 'node-test'
          ? `TAP version 13\n# tests ${row.tests}\n# fail ${row.failed}\n# cancelled 0\n# duration_ms 1\n`
          : JSON.stringify({
              numTotalTests: row.tests,
              numFailedTests: row.failed,
              numPendingTestSuites: 0,
              numRuntimeErrorTestSuites: 0,
              // A single assertion mismatch is not an additional suite-wide failure.
              snapshot: {
                failure: row.history === 'failed.jsonl',
                unmatched: Number(row.history === 'failed.jsonl'),
                unchecked: 0,
                filesRemoved: 0,
              },
              testResults: [
                {
                  status: row.failed ? 'failed' : 'passed',
                  message: '',
                  assertionResults: results,
                },
              ],
            }),
      );
      const output = join(folder, 'comparison.md');
      const code = await main(
        [
          '_check-replay',
          runner,
          row.failed ? '1' : '0',
          report,
          fileURLToPath(new URL(row.history, fixtures)),
          'base',
          output,
        ],
        { stdout: () => {}, stderr: () => {} },
      );
      expect(code, `${runner}: ${row.history}`).toBe(row.accepted ? 0 : 1);
      if (!row.accepted) expect(readFileSync(output, 'utf8')).toContain('Runner failure');
    }
  },
);
