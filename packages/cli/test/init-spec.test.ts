// The rules that both CLIs of `evalmany init` share (spec/init.md). The Python CLI reads the same
// rows in python/cli/tests/test_init_spec.py.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { type Project, workflowPath } from '../src/commands/init/detect.js';
import { updateGitignore } from '../src/commands/init/gitignore.js';
import { diff, type FilePlan } from '../src/commands/init/plan.js';
import { fill, workflowStatus } from '../src/commands/init/workflow.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const FIXTURES = new URL('../../../spec/fixtures/init/', import.meta.url);
const WORKFLOW = '.github/workflows/evalmany.yml';

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));
}

type Role = 'eval' | 'workflow' | 'ignore' | 'manifest';
const ROLE_PATH: Record<Role, string> = {
  eval: 'evals/example.eval.test.mjs',
  workflow: WORKFLOW,
  ignore: '.gitignore',
  manifest: 'package.json',
};
// A file that exists and holds something else than init would write.
const DIFFERENT: Record<Role, string> = {
  eval: 'user content\n',
  workflow: 'user content\n',
  ignore: 'node_modules/\n',
  manifest: '{"name":"x"}\n',
};

const fillRows: {
  why: string;
  template: string;
  values: Record<string, string>;
  result?: string;
  error?: string;
}[] = fixture('workflow-fill.json');
const markerRows: { why: string; text: string; status: string }[] = fixture('workflow-marker.json');
const nameRows: { folder: string | null; file: string }[] = fixture('workflow-names.json');
const updateRows: { why: string; before: string | null; after: string }[] =
  fixture('gitignore-update.json');
const diffRows: {
  why: string;
  display: string;
  before: string | null;
  after: string;
  remove: boolean;
  diff: string;
}[] = fixture('diff.json');
const planRows: {
  files: { role: Role; state: 'absent' | 'same' | 'different'; force: boolean; action: string }[];
  omittedWorkflow: {
    args: string[];
    workflow: 'intact' | 'edited' | 'unrecognized';
    force: boolean;
    action: string;
    manual: boolean;
  }[];
} = fixture('plan-states.json');

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-spec-')));
  folders.push(folder);
  return folder;
}
function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
async function run(root: string, args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(['init', '--dir', root, '--yes', ...args], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    actionCommit: SHA,
  });
  return { code, stdout, stderr };
}
/** The action that the plan shows for a path. */
function action(stdout: string, path: string): string | undefined {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^(create|update|unchanged|kept|conflict|remove) +${escaped}(?:  |$)`,
    'm',
  ).exec(stdout)?.[1];
}

describe('the shared rules of evalmany init', () => {
  it.each(markerRows)('the marker and hash of a workflow: $why', ({ text, status }) => {
    expect(workflowStatus(text)).toBe(status);
  });

  it.each(fixture<{ line: string }[]>('agent-docs.json'))(
    'prints the line for coding agents once, in a dry run and in a run: $line',
    async ({ line }) => {
      const root = scratch();
      put(root, 'package.json', '{"name":"x","devDependencies":{"vitest":"^4.1.12"}}\n');
      for (const args of [['--dry-run'], []]) {
        const { stdout } = await run(root, ['--pm', 'npm', ...args]);
        expect(stdout.split('\n').filter((printed) => printed === line)).toHaveLength(1);
      }
    },
  );

  it.each(fillRows)('fills a workflow template: $why', ({ template, values, result, error }) => {
    if (error === undefined) expect(fill(template, values)).toBe(result);
    else expect(() => fill(template, values)).toThrow(error);
  });

  it.each(nameRows)('names the workflow file $file', ({ folder, file }) => {
    // No file system: only the names of the folders count.
    const root = join(tmpdir(), 'project-root');
    const dir = folder === null ? root : join(root, folder);
    const project: Project = { dir, root, packageJson: {}, packageText: undefined };
    const path = workflowPath(project);
    expect(basename(path)).toBe(file);
    expect(dirname(path)).toBe(join(root, '.github', 'workflows'));
  });

  it.each(updateRows)('adds eval-results/ to a gitignore: $why', ({ before, after }) => {
    expect(updateGitignore(before ?? undefined)).toBe(after);
  });

  it.each(diffRows)('prints a diff: $why', ({ display, before, after, remove, diff: expected }) => {
    const file: FilePlan = {
      path: join(tmpdir(), display),
      display,
      action: remove ? 'remove' : 'update',
      before: before ?? undefined,
      after,
      ...(remove && { workflowRemoval: 'force' as const }),
    };
    expect(diff(file)).toBe(expected);
  });

  it.each(planRows.files)(
    'gives $role in state $state with force $force the action $action',
    async ({ role, state, force, action: expected }) => {
      const root = scratch();
      if (state === 'same') expect((await run(root, [])).code).toBe(0);
      if (state === 'different') put(root, ROLE_PATH[role], DIFFERENT[role]);
      const result = await run(root, force ? ['--force'] : []);
      expect(action(result.stdout, ROLE_PATH[role])).toBe(expected);
    },
  );

  it.each(planRows.omittedWorkflow)(
    'gives a $workflow workflow that init does not write with $args and force $force the action $action',
    async ({ args, workflow, force, action: expected, manual }) => {
      const root = scratch();
      expect((await run(root, [])).code).toBe(0);
      const text = readFileSync(join(root, WORKFLOW), 'utf8');
      if (workflow === 'edited') put(root, WORKFLOW, `${text}# user edit\n`);
      if (workflow === 'unrecognized') put(root, WORKFLOW, 'name: evalmany\n');
      const result = await run(root, [...args, ...(force ? ['--force'] : [])]);
      expect(action(result.stdout, WORKFLOW)).toBe(expected);
      expect(result.code).toBe(expected === 'conflict' ? 1 : 0);
      if (expected === 'conflict')
        expect(result.stderr).toContain(manual ? 'manually' : 'Run again with --force');
    },
  );
});
