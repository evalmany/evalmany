import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { main } from '../src/cli.js';
import { ACTION_REPOSITORY } from '../src/commands/init/branding.js';
import { VERSION } from '../src/version.js';

const ROOT = new URL('./init/', import.meta.url);
const SHA = '0123456789abcdef0123456789abcdef01234567';
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function tree(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    result[relative(dir, path).split(sep).join('/')] = readFileSync(path, 'utf8');
  }
  return result;
}
const cases = ['vitest', 'jest', 'node-test'].flatMap((runner) =>
  ['fake', 'openai', 'ai-sdk'].map((model) => `${runner}-${model}`),
);
cases.push(
  'vitest-fake-cjs-project',
  'vitest-fake-cts-project',
  'jest-fake-ts-project',
  'jest-fake-cts-project',
  'node-test-fake-ts-project',
  'node-test-fake-cts-project',
);

describe('init golden matrix', () => {
  it('passes the golden regeneration check', () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-init-check-')));
    folders.push(cwd);
    const script = fileURLToPath(new URL('../../../scripts/generate-init.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check'], {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Init goldens are current.');
  });

  it.each(cases)('%s writes the expected files and output', async (name) => {
    const fixture = new URL(`${name}/`, ROOT);
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-init-golden-test-')));
    folders.push(scratch);
    cpSync(new URL('input/', fixture), scratch, { recursive: true });
    const args: string[] = JSON.parse(readFileSync(new URL('argv.json', fixture), 'utf8'));
    let stdout = '';
    let stderr = '';
    const result = await main(['init', '--dir', scratch, ...args], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      actionCommit: SHA,
    });
    expect({ result, stderr }).toEqual({ result: 0, stderr: '' });
    expect(stdout).toBe(readFileSync(new URL('stdout.txt', fixture), 'utf8'));
    expect(tree(scratch)).toEqual(tree(fileURLToPath(new URL('expected/', fixture))));
    stdout = '';
    const second = await main(['init', '--dir', scratch, ...args], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      actionCommit: SHA,
    });
    expect(second).toBe(0);
    expect(stdout.match(/^unchanged/gm)).toHaveLength(4);
  });

  it.each(cases)('%s workflow follows the pinned-action and permission rules', (name) => {
    const path = new URL(`${name}/expected/.github/workflows/trialkit.yml`, ROOT);
    const content = readFileSync(path, 'utf8');
    const workflow = parseYaml(content);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.on).toEqual({
      pull_request: { types: ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled'] },
    });
    expect(workflow.jobs.comment.permissions).toEqual({ 'pull-requests': 'write' });
    expect(workflow.jobs.comment.needs).toBe('compare');
    for (const job of Object.values(workflow.jobs) as { 'timeout-minutes'?: number }[]) {
      expect(job['timeout-minutes']).toBeGreaterThan(0);
    }
    const steps = [...workflow.jobs.compare.steps, ...workflow.jobs.comment.steps] as {
      uses?: string;
      with?: Record<string, unknown>;
    }[];
    for (const step of steps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      if (step.uses?.startsWith('actions/checkout@')) {
        expect(step.with?.['persist-credentials']).toBe(false);
      }
    }
    expect(content).toContain(`${ACTION_REPOSITORY}@${SHA} # v${VERSION}`);
    expect(content).not.toMatch(/pull_request_target|API_KEY|secrets\./);
  });

  it.each(cases)('%s accepts dataset changes only with the PR label', (name) => {
    const path = new URL(`${name}/expected/.github/workflows/trialkit.yml`, ROOT);
    const workflow = parseYaml(readFileSync(path, 'utf8'));
    const compare = workflow.jobs.compare.steps.find(
      (step: { name?: string }) => step.name === 'Compare with the base',
    );
    expect(compare.env.ALLOW_DATASET_CHANGE).toBe(
      `\${{ contains(github.event.pull_request.labels.*.name, 'dataset-change') }}`,
    );
    expect(compare.run).toContain(
      'dataset_change=()\n' +
        'if [ "$ALLOW_DATASET_CHANGE" = true ]; then\n' +
        '  dataset_change+=(--allow-dataset-change)\n' +
        'fi\n',
    );
    expect(compare.run.match(/--allow-dataset-change/g)).toHaveLength(1);
    const commands = compare.run
      .split('\n')
      .filter((line: string) => line.includes(' --fail-on-regression '));
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toContain(`--fail-on-regression "\${dataset_change[@]}"`);
    }
    expect(compare.run).not.toContain('${{');
  });

  // One call for every workflow. scripts/actionlint.mjs fails in CI when actionlint is not
  // installed, and prints a notice where it skips the lint, on a developer's machine.
  it('every workflow passes actionlint', () => {
    const files = cases.map((name) =>
      fileURLToPath(new URL(`${name}/expected/.github/workflows/trialkit.yml`, ROOT)),
    );
    const script = fileURLToPath(new URL('../../../scripts/actionlint.mjs', import.meta.url));
    // The script probes actionlint and then lints. Each call has 120 s; 60 s remains.
    const lint = spawnSync(process.execPath, [script, ...files], {
      encoding: 'utf8',
      timeout: 2 * 120_000 + 60_000,
    });
    if (lint.stdout !== '') console.log(lint.stdout.trimEnd());
    expect(lint.stderr).toBe('');
    expect(lint.status, lint.stdout).toBe(0);
  });
});
