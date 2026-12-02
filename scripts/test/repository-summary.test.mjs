import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { scratchFolders, writeFiles } from './helpers.mjs';
import { readWorkflows } from './workflows.mjs';

const scratch = scratchFolders();
const { check } = readWorkflows().find(({ name }) => name === 'check.yml').workflow.jobs;
const step = check.steps.find(
  (entry) => entry.name === 'Compare the evals with those of the base commit',
);
const cli = pathToFileURL(join(import.meta.dirname, '../../packages/cli/dist/esm/bin.js')).href;
const comparison = `## Compared\n\n${'é'.repeat(300_000)}\n`;
const head = `## Head report\n\n${'ø'.repeat(300_000)}\n`;

function runComparison({
  compareExit = 0,
  compareFile = true,
  reportExit = 0,
  stale = false,
  baseReplay = 'success',
  headPreparation = 'success',
  summaryError = false,
  partial = false,
} = {}) {
  const dir = scratch('trialkit-repo-summary-');
  const summary = join(dir, 'summary.md');
  if (summaryError) mkdirSync(summary);
  const receipt = join(dir, 'step-output');
  writeFiles(dir, {
    'examples/test/eval-results/head.jsonl': '{}\n',
    'base/examples/test/eval-results/base.jsonl': '{}\n',
    'comparison-source.md': comparison,
    'report-source.md': head,
    'packages/cli/dist/esm/bin.js': `
const { deepStrictEqual } = require('node:assert/strict');
const { copyFileSync, readFileSync, readdirSync } = require('node:fs');
const args = process.argv.slice(2);
(async () => {
  if (args[0] === 'compare' || args[0] === '_compare-workflow') {
    deepStrictEqual(readdirSync(args[1]), ['base.jsonl']);
    deepStrictEqual(readdirSync(args[2]), ['head.jsonl']);
    const out = args.at(-1);
    if (process.env.COMPARE_PARTIAL === 'true') {
      require('node:fs').writeFileSync(out, '1 eval compared; gate passed.\\n');
      process.exitCode = 1;
      return;
    }
    if (process.env.COMPARE_FILE === 'true') {
      copyFileSync('comparison-source.md', out);
      if (args[0] === '_compare-workflow') process.stdout.write('complete=' + out + '\\n');
    }
    process.exitCode = Number(process.env.COMPARE_EXIT);
  } else if (args[0] === 'report') {
    process.stdout.write(readFileSync('report-source.md'));
    process.exitCode = Number(process.env.REPORT_EXIT);
  } else if (args[0] === '_write-summary') await import(${JSON.stringify(cli)});
  else throw new Error('unexpected command ' + args[0]);
})();
`,
  });
  if (stale) {
    writeFiles(dir, {
      'comparison.md': 'Stale comparison\n',
      'head-report.md': 'Stale report\n',
      'runs/base/stale.jsonl': '{"stale":true}\n',
    });
  }
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      BASE_CHECKOUT: 'success',
      BASE_REPLAY: baseReplay,
      HEAD_PREPARATION: headPreparation,
      RUNNER_TEMP: dir.replaceAll('\\', '/'),
      GITHUB_STEP_SUMMARY: summary.replaceAll('\\', '/'),
      GITHUB_OUTPUT: receipt.replaceAll('\\', '/'),
      COMPARE_FILE: String(compareFile && !partial),
      COMPARE_EXIT: String(compareExit),
      COMPARE_PARTIAL: String(partial),
      REPORT_EXIT: String(reportExit),
    },
  });
  const output = existsSync(receipt) ? readFileSync(receipt, 'utf8') : '';
  const artifact = /^artifact=([^\r\n]+)\r?$/m.exec(output)?.[1];
  return {
    ...result,
    summary,
    artifact,
    compare: artifact && join(artifact, 'comparison.md'),
    report: artifact && join(artifact, 'head-report.md'),
  };
}

it('budgets one UTF-8 payload and preserves the two full artifacts', () => {
  const run = runComparison();
  expect(run.status, run.stderr).toBe(0);
  expect(run.artifact).toBeDefined();
  const bytes = readFileSync(run.summary);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024);
  expect(text).toContain('Download the comparison artifact');
  expect(readFileSync(run.compare, 'utf8')).toBe(comparison);
  expect(readFileSync(run.report, 'utf8')).toBe(head);
});

it.each([0, 9])('does not fabricate a missing comparison (compare exits %i)', (compareExit) => {
  const run = runComparison({ compareExit, compareFile: false, stale: true });
  expect(run.status, run.stderr).toBe(compareExit || 1);
  expect(run.artifact).toBeDefined();
  expect(existsSync(run.compare)).toBe(false);
  expect(readFileSync(run.summary, 'utf8')).toBe(head);
});

it('publishes a complete failed gate and drops a partial comparison', () => {
  const failed = runComparison({ compareExit: 1 });
  expect(failed.status, failed.stderr).toBe(1);
  expect(readFileSync(failed.compare, 'utf8')).toBe(comparison);

  const partial = runComparison({ partial: true });
  expect(partial.status, partial.stderr).toBe(1);
  expect(partial.artifact === undefined || !existsSync(partial.compare)).toBe(true);
  const summary = existsSync(partial.summary) ? readFileSync(partial.summary, 'utf8') : '';
  expect(summary).toBe(head);
  expect(summary).not.toContain('gate passed');
});

it('writes no upload receipt when neither command produced an artifact', () => {
  const run = runComparison({ compareExit: 9, compareFile: false, reportExit: 5, stale: true });
  expect(run.status, run.stderr).toBe(9);
  expect(run.artifact).toBeUndefined();
  expect(existsSync(run.summary)).toBe(false);
});

it('publishes a fresh baseline-preparation notice without the earlier report', () => {
  const run = runComparison({ baseReplay: 'failure', stale: true });
  expect(run.status, run.stderr).toBe(1);
  expect(run.artifact).toBeDefined();
  expect(existsSync(run.report)).toBe(false);
  expect(readFileSync(run.compare, 'utf8')).toContain('baseline preparation failed');
  expect(readFileSync(run.summary, 'utf8')).toBe(readFileSync(run.compare, 'utf8'));
});

it('does not compare stale head history when head preparation failed', () => {
  const run = runComparison({ headPreparation: 'failure' });
  expect(run.status, run.stderr).toBe(1);
  expect(existsSync(run.report)).toBe(false);
  expect(readFileSync(run.compare, 'utf8')).toContain('head replay preparation failed');
});

it.each([0, 9])(
  'keeps the right failure when report or summary fails (compare exits %i)',
  (compareExit) => {
    const reportFailed = runComparison({ compareExit, reportExit: 5, stale: true });
    expect(reportFailed.status, reportFailed.stderr).toBe(compareExit || 5);
    expect(reportFailed.artifact).toBeDefined();
    expect(existsSync(reportFailed.report)).toBe(false);
    expect(readFileSync(reportFailed.summary, 'utf8')).toBe(comparison);

    const summaryFailed = runComparison({ compareExit, summaryError: true });
    expect(summaryFailed.status).not.toBe(0);
    if (compareExit) expect(summaryFailed.status).toBe(compareExit);
    expect(readFileSync(summaryFailed.compare, 'utf8')).toBe(comparison);
    expect(readFileSync(summaryFailed.report, 'utf8')).toBe(head);
  },
);
