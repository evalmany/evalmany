import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { parse } from 'yaml';
// @ts-expect-error The standalone action is a JavaScript entry point with no declarations.
import { MAX_COMMENT_CHARS, run } from '../../../action/comment.mjs';
// @ts-expect-error The standalone action's test transport has no declarations.
import { fakeGitHub } from '../../../scripts/test/action-github.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = new URL('../../../spec/fixtures/', import.meta.url);
const scenarios = JSON.parse(
  readFileSync(new URL('init/fatal-base-replay.json', fixtures), 'utf8'),
) as {
  name: string;
  exit: number;
  headExit?: number;
  baseExit?: number;
  first?: boolean;
  mode?:
    | 'usage'
    | 'silent'
    | 'assembly'
    | 'large'
    | 'stale'
    | 'publication'
    | 'partial'
    | 'missing-receipt';
  regression?: boolean;
  mixedBase?: boolean;
  baseComparison?: string;
}[];
const rows = scenarios.flatMap((row) =>
  (['typescript', 'python'] as const).map((language) => ({ ...row, language })),
);
const banner = '**Replay failed — comparison is diagnostic.**';
const marker = '<!-- trialkit-compare -->';
const summaryLimit = 1024 * 1024;
const partialVerdict = '2 evals compared; gate passed\n';
const nodeEntry = `
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
import {main} from ${JSON.stringify(new URL('../dist/esm/cli.js', import.meta.url).href)};
if (process.env.TRIALKIT_TEST_MODE === 'partial') {
  const write = fs.writeFile;
  fs.writeFile = async (path, ...args) => {
    if (basename(path) !== 'body.md') return write(path, ...args);
    await write(path, ${JSON.stringify(partialVerdict)});
    throw new Error('injected comparison write failure');
  };
  syncBuiltinESMExports();
}
process.exitCode = await main(process.argv.slice(2));
`;
const pythonEntry = `
import os
import sys
from pathlib import Path
from trialkit.cli import main

if os.environ.get("TRIALKIT_TEST_MODE") == "partial":
    write = Path.write_text

    def partial(path, *args, **kwargs):
        if path.name != "body.md":
            return write(path, *args, **kwargs)
        write(path, ${JSON.stringify(partialVerdict)}, encoding="utf-8", newline="\\n")
        raise OSError("injected comparison write failure")

    Path.write_text = partial

sys.exit(main(sys.argv[1:]))
`;
const padding = `${'More comparison detail.\n'.repeat(48_000)}End of complete comparison.\n`;
const cliProbe = `
run_cli() { "$TRIALKIT_TEST_PROGRAM" "$TRIALKIT_TEST_ENTRY" "$@"; }
probe_cli() {
  case "$1" in
    compare|_compare-workflow)
      case "$TRIALKIT_TEST_MODE" in usage|silent) return 2;; esac
      local status=0 out="\${@: -1}"
      printf '%s\\n' 'package manager started'
      if [ "$TRIALKIT_TEST_MODE" = missing-receipt ]; then
        run_cli "$@" > /dev/null || status=$?
      else
        run_cli "$@" || status=$?
      fi
      printf '%s\\n' 'package manager finished'
      if [ -f "$out" ]; then
        if [ "$TRIALKIT_TEST_MODE" = large ]; then
          command cat "$RUNNER_TEMP/padding.md" >> "$out" || return 1
        fi
        cp -- "$out" "$RUNNER_TEMP/observed-body.md" || return 1
      fi
      return "$status"
      ;;
    _check-replay)
      printf '%s\\n' "\${@: -2:1}" >> "$RUNNER_TEMP/checked"
      if [ "$TRIALKIT_TEST_MODE" = silent ]; then return 1; fi
      ;;
  esac
  run_cli "$@"
}
npm() { shift 3; probe_cli "$@"; }
uvx() { shift; probe_cli "$@"; }
cat() {
  if [ "$TRIALKIT_TEST_MODE" = assembly ]; then return 1; fi
  command cat "$@"
}
rm() {
  if [ "$TRIALKIT_TEST_MODE" = stale ] && [ "\${@: -1}" = "$RUNNER_TEMP/comparison.md" ]; then
    return 1
  fi
  command rm "$@"
}
mv() {
  if [ "$TRIALKIT_TEST_MODE" = publication ]; then return 1; fi
  command mv "$@"
}
`;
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
function history(dir: string, side: string, names: string[], failed?: string) {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const events = seed.map((event) => {
      const row = { ...event, runId: `${side}-${name}` };
      switch (event['type']) {
        case 'RunStarted':
          return { ...row, evalName: name };
        case 'CaseStarted':
          return { ...row, tags: ['regression'] };
        case 'CaseCompleted':
          if (name === failed) return { ...row, outcome: 'fail', passes: 0, failures: 1 };
          break;
        case 'RunCompleted':
          if (name === failed) return { ...row, summary: { ok: false } };
          break;
      }
      return row;
    });
    writeFileSync(
      join(dir, `${name}.jsonl`),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
  }
}
function nativeReport(
  dir: string,
  name: string,
  names: string[],
  language: string,
  failures: readonly string[] = [],
) {
  const exit = Number(failures.length > 0);
  if (language === 'python') {
    const source = join(dir, `${name.replaceAll('-', '_')}.py`);
    const path = join(dir, `${name}.xml`);
    writeFileSync(
      source,
      names
        .map((id) => `def test_${id}():\n    ${failures.includes(id) ? 'assert False' : 'pass'}\n`)
        .join('\n'),
    );
    const result = spawnSync(
      python,
      ['-m', 'pytest', source, '-q', '-p', 'no:xdist', '-p', 'no:asyncio', `--junitxml=${path}`],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(result.status, result.stdout + result.stderr).toBe(exit);
    return path;
  }
  const source = join(dir, `${name}.test.cjs`);
  writeFileSync(
    source,
    names
      .map(
        (id) =>
          `require('node:test')('${id}',()=>{${failures.includes(id) ? "throw new Error('bad answer');" : ''}});`,
      )
      .join('\n'),
  );
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', source], {
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(exit);
  const path = join(dir, `${name}.tap`);
  writeFileSync(path, result.stdout);
  return path;
}
async function postComment(dir: string, file: string) {
  const github = fakeGitHub({ headSha: 'a'.repeat(40) });
  const event = join(dir, 'event.json');
  const summary = join(dir, 'comment-summary.md');
  writeFileSync(
    event,
    JSON.stringify({
      pull_request: {
        number: 7,
        head: { sha: 'a'.repeat(40), repo: { full_name: 'octo/repo' } },
        base: { sha: 'b'.repeat(40) },
      },
    }),
  );
  await run(
    {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_REPOSITORY: 'octo/repo',
      GITHUB_API_URL: 'https://api.github.test/',
      GITHUB_SERVER_URL: 'https://github.test',
      GITHUB_RUN_ID: '1234',
      GITHUB_STEP_SUMMARY: summary,
      INPUT_FILE: file,
      INPUT_MARKER: marker,
      INPUT_TOKEN: 'test-token',
      INPUT_AUTHOR: 'github-actions[bot]',
    },
    { fetch: github.fetch, write: () => {} },
  );
  expect(github.comments).toHaveLength(1);
  const body: string = github.comments[0].body;
  expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
  return { body, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
}

function prepareHeadReplayEvidence(dir: string, row: (typeof rows)[number]) {
  const failed = row.regression ? 'A' : undefined;
  const head = row.mixedBase ? ['probe'] : ['A', 'B'];
  history(join(dir, 'eval-results'), 'head', head, failed);
  if (row.mode !== 'silent') {
    const name = row.language === 'typescript' ? 'eval-results/node-test' : 'head-replay';
    nativeReport(dir, name, head, row.language, failed ? [failed] : []);
  }
}

function prepareBaseReplayEvidence(dir: string, row: (typeof rows)[number], baseExit: number) {
  if (row.first) {
    history(join(dir, '.trialkit-base/eval-results'), 'older', ['A', 'B']);
    return;
  }

  const baseDir = join(dir, '.trialkit-base/eval-results');
  const base = row.mixedBase ? ['A', 'B'] : ['A'];
  if (row.mixedBase) {
    mkdirSync(baseDir, { recursive: true });
    copyFileSync(
      new URL('cli/replay-reports/mixed-case-error.jsonl', fixtures),
      join(baseDir, 'mixed.jsonl'),
    );
  } else {
    history(baseDir, 'base', base);
  }
  const report = nativeReport(dir, 'base-replay', base, row.language, row.mixedBase ? base : []);
  writeFileSync(
    join(dir, 'base-replay-status.json'),
    JSON.stringify({ runner: 'node-test', report, exitCode: baseExit }),
  );
}

function runGeneratedCompare(row: (typeof rows)[number], missingHeadResults = false) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-compare-replay-'));
  folders.push(dir);
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, 'package.json'), '{}');
  const typescript = row.language === 'typescript';
  const entry = join(dir, typescript ? 'cli.mjs' : 'cli.py');
  writeFileSync(entry, typescript ? nodeEntry : pythonEntry);
  const command = typescript ? process.execPath : python;
  const argv = [entry, 'init', '--yes', '--dir', dir, '--pm', typescript ? 'npm' : 'uv'];
  if (typescript) argv.push('--runner', 'node-test');
  const initialized = spawnSync(command, argv, { cwd: repo, encoding: 'utf8' });
  expect(initialized.status, initialized.stderr).toBe(0);
  const model = parse(readFileSync(join(dir, '.github/workflows/trialkit.yml'), 'utf8')) as {
    jobs: { compare: { steps: { name?: string; run: string; env?: Record<string, string> }[] } };
  };
  const step = model.jobs.compare.steps.find(
    (candidate) => candidate.name === 'Compare with the base',
  );
  if (!step) throw new Error('missing generated compare step');
  const headExit = row.headExit ?? 0;
  const baseExit = row.baseExit ?? 0;
  if (!missingHeadResults) prepareHeadReplayEvidence(dir, row);
  prepareBaseReplayEvidence(dir, row, baseExit);
  const stale = join(dir, 'comparison.md');
  writeFileSync(stale, 'Stale green report.\n');
  const stepOutput = join(dir, 'step-output');
  writeFileSync(stepOutput, '');
  if (row.mode === 'large') writeFileSync(join(dir, 'padding.md'), padding);
  const summaryFile = join(dir, 'summary.md');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', cliProbe + step.run], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      ...step.env,
      BASE: 'success',
      FIRST: String(row.first ?? false),
      HEAD_EXIT: String(headExit),
      BASE_EXIT: String(baseExit),
      ALLOW_DATASET_CHANGE: 'false',
      RUNNER_TEMP: dir.replaceAll('\\', '/'),
      GITHUB_OUTPUT: stepOutput.replaceAll('\\', '/'),
      GITHUB_STEP_SUMMARY: summaryFile.replaceAll('\\', '/'),
      TRIALKIT_TEST_MODE: row.mode ?? '',
      TRIALKIT_TEST_PROGRAM: command.replaceAll('\\', '/'),
      TRIALKIT_TEST_ENTRY: entry.replaceAll('\\', '/'),
    },
  });
  return { result, dir, stale, stepOutput, summaryFile, headExit, baseExit };
}

type WorkflowRun = ReturnType<typeof runGeneratedCompare>;

async function expectUnpublished({ dir, stale, summaryFile }: WorkflowRun, receipt: string) {
  expect(receipt).toBe('');
  const comparisons = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.name === 'comparison.md',
  );
  expect(comparisons, 'only the stale file exists').toHaveLength(1);
  expect(readFileSync(stale, 'utf8')).toBe('Stale green report.\n');
  expect(existsSync(summaryFile)).toBe(false);
  const post = await postComment(dir, join(dir, 'download', 'comparison.md'));
  expect(post.body).toContain('Not compared: the compare step wrote no comparison');
  expect(post.body).not.toContain('gate passed');
}

async function expectInterruptedWrite(workflow: WorkflowRun, observed: string, receipt: string) {
  expect(workflow.result.stderr).toContain('injected comparison write failure');
  expect(readFileSync(observed, 'utf8')).toBe(partialVerdict);
  if (workflow.headExit === 0) return expectUnpublished(workflow, receipt);
  expect(receipt).toMatch(/^comparison=.+\/comparison\.md\n$/);
  const report = readFileSync(receipt.slice('comparison='.length).trimEnd(), 'utf8');
  expect(report.startsWith(banner)).toBe(true);
  expect(report).toContain('Runner failure: the head replay');
  expect(report).not.toContain(partialVerdict);
  expect(readFileSync(workflow.summaryFile, 'utf8')).not.toContain(partialVerdict);
}

async function expectTruncatedReplay(dir: string, output: string, summary: string, text: string) {
  const post = await postComment(dir, output);
  expect(post.body.startsWith(`${marker}\n\n${banner}\n`)).toBe(true);
  expect(post.body).toContain('longer than a comment or step summary');
  for (const limited of [summary, post.summary]) {
    expect(limited.startsWith(`${banner}\n`)).toBe(true);
    expect(limited).toContain('Summary truncated');
    expect(Buffer.byteLength(limited)).toBeLessThanOrEqual(summaryLimit);
    expect(limited).not.toContain('End of complete comparison.');
  }
  expect(Buffer.byteLength(text)).toBeGreaterThan(summaryLimit);
  expect(readFileSync(output, 'utf8')).toBe(text);
}

it.each([0, 7])('reports the missing head TAP file after node:test exits %s', (headExit) => {
  const { result, stepOutput, summaryFile } = runGeneratedCompare(
    { name: 'missing head results', language: 'typescript', exit: 1, headExit },
    true,
  );
  expect(result.status, result.stderr).toBe(1);
  const receipt = readFileSync(stepOutput, 'utf8').trim();
  expect(receipt).toMatch(/^comparison=.+\/comparison\.md$/);
  for (const report of [receipt.slice('comparison='.length), summaryFile]) {
    const text = readFileSync(report, 'utf8');
    expect(text).toContain('Runner failure: the head replay');
    expect(text).toContain(
      '--test-reporter=tap --test-reporter-destination=eval-results/node-test.tap',
    );
    expect(text).not.toContain('gate passed');
  }
});

it.each(rows)('$language workflow: $name', async (row) => {
  const workflow = runGeneratedCompare(row);
  const { result, dir, stale, stepOutput, summaryFile, headExit, baseExit } = workflow;
  expect(result.status, result.stderr).toBe(row.exit);
  expect(readFileSync(join(dir, 'checked'), 'utf8')).toBe(row.first ? 'head\n' : 'head\nbase\n');
  const observed = join(dir, 'observed-body.md');
  const receipt = readFileSync(stepOutput, 'utf8');
  const missingReceiptError = result.stderr.includes(
    'compare exited 0 without a completion receipt',
  );
  const unpublishedBody = ['assembly', 'publication', 'missing-receipt'].includes(row.mode ?? '');
  if (row.mode === 'partial') {
    expect(missingReceiptError).toBe(false);
    return expectInterruptedWrite(workflow, observed, receipt);
  }
  if (unpublishedBody || row.mode === 'usage') {
    if (unpublishedBody) expect(readFileSync(observed, 'utf8')).toContain('gate passed');
    await expectUnpublished(workflow, receipt);
    expect(missingReceiptError).toBe(row.mode === 'missing-receipt');
    return;
  }
  expect(missingReceiptError).toBe(false);

  expect(receipt).toMatch(/^comparison=.+\/comparison\.md\n$/);
  const output = receipt.slice('comparison='.length).trimEnd();
  expect(output).not.toBe(stale.replaceAll('\\', '/'));
  expect(readFileSync(stale, 'utf8')).toBe('Stale green report.\n');
  const text = readFileSync(output, 'utf8');
  const summary = readFileSync(summaryFile, 'utf8');
  if (row.mode === 'silent') {
    expect(text.trimEnd()).toBe(banner);
    expect(summary.trimEnd()).toBe(banner);
    return;
  }

  const body = readFileSync(observed, 'utf8');
  expect(body).toContain('Total coverage:');
  expect(body).toContain(row.baseComparison ?? 'no run in base');
  if (row.regression) {
    expect(text).toBe(body);
    expect(text).toContain('Gate failed: quality regression');
    expect(text).not.toContain(banner);
  } else if (row.exit === 0) {
    expect(text).toBe(body);
  } else {
    expect(text.split('\n')[0]).toBe(banner);
    expect(text.split(banner)).toHaveLength(2);
    expect(text.endsWith(body)).toBe(true);
    const notes = text.slice(0, -body.length);
    expect(notes.includes('Runner failure: the head replay')).toBe(headExit !== 0);
    expect(notes.includes('Runner failure: the base replay')).toBe(baseExit !== 0);
  }
  if (row.mode === 'large') {
    await expectTruncatedReplay(dir, output, summary, text);
  } else {
    expect(summary.trimEnd()).toBe(text.trimEnd());
  }
});
