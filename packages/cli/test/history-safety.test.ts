import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { symlinkForTest } from './helpers.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('input-preparation.json', root), 'utf8')) as {
  name: string;
  base: string;
  head?: 'cost' | 'cost-mixed' | 'dangling-file';
  allowMissing: boolean;
  gate: boolean;
  exitCode: number;
  inputStatus?: string;
  inputCount?: number;
  lineWarnings?: number;
  flags?: string[];
  runIds?: string[];
  preserveOut?: boolean;
  noComparison?: true;
}[];
const seed = readFileSync(new URL('histories/gate/base.jsonl', root), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as Record<string, unknown>)
  .filter((event) => event['runId'] === 'a-base');

function configuredRun(runId: string, cohort: string, failure = false, hash?: string): string {
  const lines = seed.map((event) => {
    const row = { ...event, runId };
    if (event['type'] === 'RunStarted')
      return { ...row, config: { cohort }, ...(hash && { configHash: hash }) };
    if (failure && event['type'] === 'CaseCompleted')
      return { ...row, outcome: 'fail', passes: 0, failures: 1 };
    if (event['type'] === 'RunCompleted')
      return { ...row, summary: { ok: !failure, usage: { cost: 0 } } };
    return row;
  });
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type Row = (typeof rows)[number];
type Skip = (note: string) => void;

function linkedHistory(folder: string, skip: Skip): [string, string] {
  const nested = join(folder, 'other', 'nested');
  mkdirSync(nested, { recursive: true });
  symlinkForTest(nested, join(folder, 'link'), 'dir', skip);
  // Win32 normalizes `..` before following the link; use direct traversal there.
  const windows = process.platform === 'win32';
  const head = join(folder, 'runs.jsonl');
  writeFileSync(
    join(folder, 'other', windows ? 'nested' : '', 'runs.jsonl'),
    configuredRun('resolved-base', 'baseline') + configuredRun('wrong-head', 'candidate'),
  );
  writeFileSync(head, configuredRun('actual-head', 'candidate', true));
  return [`${folder}/${windows ? 'link/runs.jsonl' : 'link/../runs.jsonl'}`, head];
}

function linkedDirectory(folder: string, skip: Skip): [string, string] {
  const actual = join(folder, 'actual');
  const head = join(actual, 'history');
  const nested = join(actual, 'nested');
  mkdirSync(head, { recursive: true });
  mkdirSync(nested);
  const windows = process.platform === 'win32';
  symlinkForTest(windows ? head : nested, join(folder, 'link'), 'dir', skip);
  writeFileSync(
    join(head, 'runs.jsonl'),
    configuredRun('resolved-base', 'baseline') + configuredRun('actual-head', 'candidate', true),
  );
  const wrong = join(folder, 'history');
  mkdirSync(wrong);
  writeFileSync(
    join(wrong, 'runs.jsonl'),
    configuredRun('wrong-base', 'baseline') + configuredRun('wrong-head', 'candidate'),
  );
  return [`${folder}/${windows ? 'link' : 'link/../history'}`, head];
}

function aliasedFile(folder: string, usable: boolean): [string, string] {
  const base = join(folder, 'base.jsonl');
  const head = join(folder, 'head.jsonl');
  const runs = usable
    ? configuredRun('resolved-base', 'baseline') + configuredRun('actual-head', 'candidate', true)
    : '';
  writeFileSync(base, `not JSON\n${runs}`);
  linkSync(base, head);
  mkdirSync(join(folder, 'parent'));
  return [`${folder}/parent/../base.jsonl`, head];
}

function historyPaths(row: Row, folder: string, skip: Skip): [string, string] {
  switch (row.base) {
    case 'linked-parent':
      return linkedHistory(folder, skip);
    case 'linked-directory':
      return linkedDirectory(folder, skip);
    case 'shared-file':
    case 'unusable-alias':
      return aliasedFile(folder, row.base === 'shared-file');
  }
  let base = join(folder, row.base === 'missing-file' ? 'base.jsonl' : 'base');
  let head = fileURLToPath(new URL('histories/gate/head-configured.jsonl', root));
  if (row.base.startsWith('dangling-')) {
    mkdirSync(base);
    const link = join(base, 'dangling.jsonl');
    symlinkForTest(join(folder, 'missing-target.jsonl'), link, 'file', skip);
    if (row.base === 'dangling-file') base = link;
  } else if (row.base === 'shared-mixed') {
    mkdirSync(base);
    writeFileSync(join(base, 'bad.jsonl'), '{"type":');
    writeFileSync(
      join(base, 'good.jsonl'),
      configuredRun('selected-base', 'baseline', false, `sha256:a${'0'.repeat(63)}`) +
        configuredRun('selected-head', 'candidate', false, `sha256:a${'1'.repeat(63)}`),
    );
    head = base;
  } else if (row.base === 'clean') {
    writeFileSync(base, configuredRun('clean-base', 'baseline'));
  } else if (!row.base.startsWith('missing')) {
    mkdirSync(base);
    writeFileSync(join(base, 'bad.jsonl'), 'not JSON\n');
    if (row.base === 'mixed')
      writeFileSync(
        join(base, 'good.jsonl'),
        `${seed.map((event) => JSON.stringify(event)).join('\n')}\n`,
      );
  }
  if (row.head === 'dangling-file') {
    head = join(folder, 'head.jsonl');
    symlinkForTest(join(folder, 'missing-target.jsonl'), head, 'file', skip);
  } else if (row.head) {
    head = join(folder, 'head');
    mkdirSync(head);
    writeFileSync(join(head, 'good.jsonl'), configuredRun('zero-head', 'candidate'));
    if (row.head === 'cost-mixed') writeFileSync(join(head, 'bad.jsonl'), '{"type":');
  }
  return [base, head];
}

function expectRegression(row: Row, stdout: string): void {
  const result = JSON.parse(stdout);
  expect(result.evals).toHaveLength(1);
  expect([result.evals[0].base.runId, result.evals[0].head.runId]).toEqual(row.runIds);
  expect(result.failureCategories).toEqual(['quality-regression']);
  expect(result.failed).toBe(true);
}

function expectCostOnly(row: Row, stdout: string, stderr: string): void {
  const comparison = JSON.parse(stdout);
  expect(comparison.failed).toBe(false);
  expect(stderr).not.toMatch(/input is (unreadable|unusable)/);
  if (row.noComparison) {
    expect(comparison.evals).toEqual([]);
    expect(comparison.notCompared).toHaveLength(1);
    expect(stderr).toContain('the cost gate still applies');
  }
}

it.for(rows)('$name', async (row, { skip }) => {
  const folder = mkdtempSync(join(tmpdir(), 'evalmany-history-safety-'));
  folders.push(folder);
  const [base, head] = historyPaths(row, folder, skip);
  const output = join(folder, 'existing.md');
  if (row.preserveOut) writeFileSync(output, 'keep this exact output\n');
  let stderr = '';
  let stdout = '';
  const code = await main(
    [
      'compare',
      base,
      head,
      '--format',
      'json',
      '--no-gate-rate',
      ...(row.allowMissing ? ['--allow-missing-base'] : []),
      ...(row.gate ? ['--fail-on-regression'] : []),
      ...(row.flags ?? []),
      ...(row.preserveOut ? ['--out', output] : []),
    ],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.exitCode);
  if (row.lineWarnings !== undefined)
    expect(stderr.split('invalid JSON')).toHaveLength(row.lineWarnings + 1);
  if (row.runIds) {
    expectRegression(row, stdout);
  } else if (row.exitCode === 2) {
    expect(stderr).toContain(`--base-config sha256:a matches 2 configs in ${base}`);
    expect(stderr).not.toContain('input is unusable');
  } else if (row.inputStatus || (row.gate && !row.base.startsWith('missing'))) {
    const status = row.inputStatus ?? 'unusable';
    expect(stderr.split(`input is ${status}`)).toHaveLength((row.inputCount ?? 1) + 1);
    expect(stdout).toBe('');
  } else if (row.head) {
    expectCostOnly(row, stdout, stderr);
  }
  if (row.preserveOut) {
    expect(stdout).toBe('');
    expect(readFileSync(output, 'utf8')).toBe('keep this exact output\n');
  }
});

const evidence = JSON.parse(readFileSync(new URL('gate-evidence.json', root), 'utf8')) as {
  name: string;
  tail?: string;
  prefix?: string;
  extra?:
    | 'serial'
    | 'interleaved'
    | 'orphan'
    | 'worker'
    | 'added'
    | 'first'
    | 'incomplete'
    | 'removed';
  gate?: string[];
  informationalExit?: number;
  empty?: boolean;
  baseSummary?: object;
  headSummary?: object;
  diagnostic?: string;
  warning?: string;
}[];

function evidenceFiles(row: (typeof evidence)[number]) {
  const folder = mkdtempSync(join(tmpdir(), 'evalmany-gate-evidence-'));
  folders.push(folder);
  const base = join(folder, 'base.jsonl');
  const headDir = join(folder, 'head');
  const head = join(headDir, 'head.jsonl');
  const lines = (runId: string, summary?: object) =>
    seed.map((event) =>
      JSON.stringify({
        ...event,
        ...(event['type'] === 'RunStarted' && runId === 'removed' && { evalName: 'removed' }),
        ...(event['type'] === 'RunStarted' &&
          runId === 'head' &&
          row.extra === 'added' && { evalName: 'new' }),
        ...(runId === 'other' && row.extra === 'incomplete' && { time: '2026-11-02T10:00:00Z' }),
        ...(runId === 'other' && row.extra === 'worker' && { time: '2026-10-31T10:00:00Z' }),
        runId,
        ...(event['type'] === 'RunCompleted' && { summary: { ok: true, ...summary } }),
      }),
    );
  let run = lines('head', row.headSummary);
  const extra = lines('other');
  if (row.extra === 'interleaved') {
    run = run.flatMap((line, index) => {
      const other = extra[index];
      if (other === undefined) throw new Error('worker fixture has no matching event');
      return [line, other];
    });
  } else if (row.extra === 'serial' || row.extra === 'added') run.push(...extra);
  else if (row.extra === 'incomplete') run.push(...extra.slice(0, -1));
  else if (row.extra === 'orphan') run.push('{"type":"RunStarted",', ...extra.slice(-1));
  mkdirSync(headDir);
  const baseline = lines('base', row.baseSummary);
  if (row.extra === 'removed')
    baseline.push(
      ...lines('removed', row.baseSummary).filter((line) => !line.includes('CaseCompleted')),
    );
  writeFileSync(base, `${baseline.join('\n')}\n`);
  writeFileSync(head, `${[row.prefix, ...run, row.tail].filter(Boolean).join('\n')}\n`);
  if (row.extra === 'worker')
    writeFileSync(join(headDir, 'worker.jsonl'), [...extra.slice(0, -1), '{"type":'].join('\n'));
  if (row.empty) writeFileSync(join(headDir, 'empty.jsonl'), '');
  return { folder, base, headDir };
}

it.for(evidence)('gate evidence: $name', async (row) => {
  const { folder, base, headDir } = evidenceFiles(row);
  const capture = async (args: string[]) => {
    let stderr = '';
    let stdout = '';
    const code = await main(args, {
      stderr: (text) => {
        stderr += text;
      },
      stdout: (text) => {
        stdout += text;
      },
    });
    return { code, stderr, stdout };
  };
  const compare = ['compare', base, headDir, '--by='];
  if (row.extra === 'first') {
    compare[1] = join(folder, 'missing.jsonl');
    compare.push('--allow-missing-base');
  }
  const gated = await capture([...compare, ...(row.gate ?? ['--fail-on-regression'])]);
  expect(gated.code, gated.stderr).toBe(row.diagnostic ? 1 : 0);
  if (row.diagnostic) {
    expect(gated.stderr).toContain(row.diagnostic);
    expect(gated.stdout).toBe('');
  }
  for (const argv of [compare, ['report', headDir, '--format', 'json']]) {
    const informational = await capture(argv);
    expect(informational.code, informational.stderr).toBe(
      argv === compare ? (row.informationalExit ?? 0) : 0,
    );
    expect(informational.stdout).not.toBe('');
    if (row.warning) expect(informational.stderr).toContain(row.warning);
  }
  expect((await capture(['report', base])).code).toBe(0);
});
