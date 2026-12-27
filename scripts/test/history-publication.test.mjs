import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';
import { readWorkflows } from './workflows.mjs';

const scratch = scratchFolders();
const jobs = readWorkflows().find(({ name }) => name === 'evals.yml').workflow.jobs;
const { publish, report } = jobs;
const evaluate = jobs.eval;
const expression = (value) => `\${{ ${value} }}`;
const step = publish.steps.find(
  (entry) => entry.name === 'Append the records to the eval-history branch',
);
const ref = 'refs/heads/eval-history';
const git = (cwd, ...args) => scratchGit(cwd).git(...args);

function remote() {
  const dir = scratch('evalmany-history-remote-');
  git(dir, 'init', '--bare', '--quiet');
  git(dir, 'config', 'core.hooksPath', join(dir, 'hooks'));
  return dir;
}

function publication(
  origin,
  record,
  { fault = 'none', inheritedEnv = process.env, artifactId = 'attempt-2', decoy } = {},
) {
  const dir = scratch('evalmany-history-checkout-');
  const work = join(dir, 'work');
  mkdirSync(work);
  const { env, git: setup } = scratchGit(work, inheritedEnv);
  setup('init', '--quiet', '--initial-branch=main');
  setup('config', 'user.name', 'Test');
  setup('config', 'user.email', 'test@example.invalid');
  setup('config', 'commit.gpgSign', 'false');
  setup('config', 'core.hooksPath', join(dir, 'hooks'));
  setup('commit', '--allow-empty', '--quiet', '-m', 'main');
  setup('remote', 'add', 'origin', origin);
  writeFiles(dir, {
    'eval-results/run.jsonl': record,
    ...(decoy === undefined ? {} : { 'old-name/run.jsonl': decoy }),
  });
  const shim = `git() {
  echo "$*" >> "$RUNNER_TEMP/git-calls"
  if [ "$FAULT" = "$1" ] || [ "$FAULT" = "$3" ]; then
    echo "injected git $FAULT failure" >&2
    return 73
  fi
  command git "$@"
}
`;
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', shim + step.run],
    {
      cwd: work,
      env: {
        ...env,
        RUNNER_TEMP: dir.replaceAll('\\', '/'),
        GITHUB_SHA: 'head',
        TRIAGE_EVAL_MODELS: 'probe',
        FAULT: fault,
        ARTIFACT_ID: artifactId,
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  const callsPath = join(dir, 'git-calls');
  const calls = existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '';
  return { ...result, calls, work };
}

it('publishes a previously absent history and skips commit and push on a byte-identical rerun', () => {
  const origin = remote();
  const first = publication(origin, '{"sample":1}\n');
  expect(first.status, first.stderr).toBe(0);
  const commit = git(origin, 'rev-parse', ref);
  expect(git(origin, 'show', `${ref}:support-triage/run.jsonl`)).toBe('{"sample":1}');
  const identical = publication(origin, '{"sample":1}\n');
  expect(identical.status, identical.stderr).toBe(0);
  expect(identical.calls).not.toMatch(/-C history (commit|push)/);
  expect(git(origin, 'rev-parse', ref)).toBe(commit);
});

it('never changes the caller repository even with a Git hook environment', () => {
  const caller = scratch('evalmany-history-caller-');
  const fixture = scratchGit(caller);
  fixture.git('init', '--quiet');
  fixture.git('config', 'user.name', 'Do not replace');
  const configPath = join(caller, '.git/config');
  const before = readFileSync(configPath);
  const origin = remote();
  const result = publication(origin, '{"sample":1}\n', {
    inheritedEnv: {
      ...fixture.env,
      GIT_DIR: join(caller, '.git'),
      GIT_WORK_TREE: caller,
      GIT_CEILING_DIRECTORIES: caller,
    },
  });
  expect(readFileSync(configPath)).toEqual(before);
  expect(fixture.git('for-each-ref')).toBe('');
  expect(result.status, result.stderr).toBe(0);
  expect(git(origin, 'show', `${ref}:support-triage/run.jsonl`)).toBe('{"sample":1}');
});

it.each(['ls-remote', 'fetch', 'diff', 'commit'])(
  'fails on a %s error without pushing',
  (fault) => {
    const origin = remote();
    const first = publication(origin, '{"sample":1}\n');
    expect(first.status, first.stderr).toBe(0);
    const commit = git(origin, 'rev-parse', ref);
    const failed = publication(origin, '{"sample":2}\n', { fault });
    expect(failed.status, failed.stderr).toBe(73);
    expect(failed.calls).not.toContain('--orphan');
    expect(failed.calls).not.toContain('-C history push');
    expect(git(origin, 'rev-parse', ref)).toBe(commit);
  },
);

it('uses this attempt’s artifact id and does not republish an older same-name artifact', () => {
  const upload = evaluate.steps.find((entry) => entry.uses?.startsWith('actions/upload-artifact@'));
  const download = publish.steps.find((entry) =>
    entry.uses?.startsWith('actions/download-artifact@'),
  );
  const fail = evaluate.steps.find((entry) => entry.name === 'Fail when the eval failed');
  expect(upload.id).toBe('keep');
  expect(evaluate.outputs.records).toBe(expression('steps.keep.outputs.artifact-id'));
  expect(evaluate.steps.indexOf(upload)).toBeLessThan(evaluate.steps.indexOf(fail));
  expect(publish.if).not.toContain('needs.eval.result');
  expect(download.if).toBe(expression("needs.eval.outputs.records != ''"));
  expect(download.with.name).toBeUndefined();
  expect(download.with['artifact-ids']).toBe(expression('needs.eval.outputs.records'));
  expect(step.env.ARTIFACT_ID).toBe(expression('needs.eval.outputs.records'));

  const origin = remote();
  const first = publication(origin, '{"sample":1}\n');
  expect(first.status, first.stderr).toBe(0);
  const commit = git(origin, 'rev-parse', ref);
  const missed = publication(origin, '{"sample":9}\n', { artifactId: '' });
  expect(missed.status, missed.stderr).not.toBe(0);
  expect(missed.stderr).toContain('no eval-results artifact');
  expect(git(origin, 'rev-parse', ref)).toBe(commit);

  const again = remote();
  const published = publication(again, '{"sample":2}\n', {
    artifactId: '200',
    decoy: '{"sample":1}\n',
  });
  expect(published.status, published.stderr).toBe(0);
  expect(git(again, 'show', `${ref}:support-triage/run.jsonl`)).toBe('{"sample":2}');
});

it('fails when the remote rejects a push, and only a successful publish enables the report', () => {
  const origin = remote();
  const first = publication(origin, '{"sample":1}\n');
  expect(first.status, first.stderr).toBe(0);
  const commit = git(origin, 'rev-parse', ref);
  writeFiles(origin, {
    'hooks/pre-receive': '#!/bin/sh\necho "publication rejected" >&2\nexit 1\n',
  });
  chmodSync(join(origin, 'hooks/pre-receive'), 0o755);
  const failed = publication(origin, '{"sample":2}\n');
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain('publication rejected');
  expect(existsSync(join(failed.work, 'history/support-triage/run.jsonl'))).toBe(true);
  expect(git(origin, 'rev-parse', ref)).toBe(commit);
  expect(report.needs).toBe('publish');
  expect(report.if).toContain("needs.publish.result == 'success'");
  expect(publish.steps.filter((entry) => entry.run)).toEqual([step]);
  expect(step.env).toEqual({ ARTIFACT_ID: expression('needs.eval.outputs.records') });
});
