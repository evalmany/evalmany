import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { run } from '../../action/comment.mjs';
import { BOT, fakeGitHub } from './action-github.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';
import { readWorkflows, stepsOf } from './workflows.mjs';

// check.yml runs the action of this repository from its own path, so the repository is the first
// user of the action. These tests keep the wiring: the path exists, and the comment job gets the
// file that the check job keeps. A broken wiring posts "Not compared" on every pull request, and
// `continue-on-error` on the step hides it from the run.

const root = join(import.meta.dirname, '..', '..');
const workflows = readWorkflows();
const { check, comment } = workflows.find(({ name }) => name === 'check.yml').workflow.jobs;
const using = (job, action) => job.steps.filter((step) => step.uses?.startsWith(action));
const scratch = scratchFolders();
const expression = (value) => `\${{ ${value} }}`;
const gate = "env.EVAL_GATE == 'true'";
const offline = join(root, 'scripts/run-offline.mjs');
const downloadFile = (id) =>
  expression(
    `steps.${id}.outcome == 'success' && format('{0}/comparison/comparison.md', runner.temp) || ''`,
  );

function sampleCommit(dir, name) {
  mkdirSync(dir);
  const { git } = scratchGit(dir);
  git('init', '--quiet');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--allow-empty',
    '--no-verify',
    '--quiet',
    '-m',
    name,
  );
  return git('rev-parse', 'HEAD');
}

function replayProbe(dir) {
  const source = (file) => JSON.stringify(pathToFileURL(join(root, file)).href);
  writeFiles(dir, {
    'probe.mjs': `
import { runEval } from ${source('packages/core/dist/esm/index.js')};
import { ciLabels } from ${source('examples/support-triage/evals/triage.eval.ts')};
await runEval({
  name: 'revision probe',
  dataset: { cases: [{ id: 'one', input: 'offline' }] },
  task: (input) => input,
  scorers: [{ name: 'check', version: '1', score: () => ({ pass: true, value: 1 }) }],
}, { labels: ciLabels(), reporters: [{ onEvent(event) {
  if (event.type === 'RunStarted') console.log(JSON.stringify(event));
} }] });
`,
  });
}

function started(result) {
  expect(result.status, `${result.error ?? ''}\n${result.stderr}`).toBe(0);
  const event = JSON.parse(result.stdout.trim());
  expect(event.type).toBe('RunStarted');
  return event.labels;
}

function runOffline(dir, env) {
  return spawnSync(process.execPath, [offline, `"${process.execPath}" probe.mjs`], {
    cwd: dir,
    env: scratchGit(dir, env).env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('the workflows that run the action of this repository', () => {
  it('use only local actions that have a manifest, and check.yml uses ./action', () => {
    const local = stepsOf(workflows)
      .map(({ step }) => step.uses)
      .filter((uses) => uses?.startsWith('./'));

    expect(local).toContain('./action');
    for (const uses of local) expect(existsSync(join(root, uses, 'action.yml')), uses).toBe(true);
  });

  it('post the comment only on a pull request that asks for it, because a comment sends emails', () => {
    expect(comment.if).toContain(
      "&& contains(github.event.pull_request.labels.*.name, 'test-comment')",
    );
    expect(comment.if).not.toContain('||');
  });

  it('give the comment step the file that the check job keeps for it', () => {
    const [upload] = using(check, 'actions/upload-artifact@');
    const [download] = using(comment, 'actions/download-artifact@');
    const [post] = using(comment, './action');

    expect(upload.id).toBe('keep');
    expect(check.outputs.comparison_artifact).toBe(expression('steps.keep.outputs.artifact-id'));
    expect(download.if).toBe(expression("needs.check.outputs.comparison_artifact != ''"));
    expect(download.with.name).toBeUndefined();
    expect(download.with['artifact-ids']).toBe(
      expression('needs.check.outputs.comparison_artifact'),
    );
    expect(upload.with.path.trim().split('\n')).toEqual([
      `${expression('steps.verdict.outputs.artifact')}/comparison.md`,
      `${expression('steps.verdict.outputs.artifact')}/head-report.md`,
    ]);
    expect(post.with.file).toBe(downloadFile(download.id));
  });

  it.each(['failure', 'skipped', 'success'])(
    'publishes only a successful download (%s)',
    async (outcome) => {
      const [download] = using(comment, 'actions/download-artifact@');
      const [post] = using(comment, './action');
      const dir = scratch('evalmany-download-');
      const headSha = 'a'.repeat(40);
      const file = 'comparison/comparison.md';
      const comparison =
        outcome === 'success' ? 'Gate failed: quality regression.' : 'Gate passed.';
      const github = fakeGitHub({
        headSha,
        comments: [{ body: '<!-- evalmany-compare -->\n\nPrevious verdict', user: BOT }],
      });
      writeFiles(dir, {
        'event.json': JSON.stringify({
          pull_request: { number: 7, head: { sha: headSha, repo: { full_name: 'octo/repo' } } },
        }),
        [file]: comparison,
      });

      // Even a failed or skipped download can leave a readable file in its destination.
      expect(post.with.file).toBe(downloadFile(download.id));
      expect(download['continue-on-error']).toBe(true);
      await run(
        {
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: join(dir, 'event.json'),
          GITHUB_REPOSITORY: 'octo/repo',
          GITHUB_API_URL: 'https://api.github.test',
          GITHUB_SERVER_URL: 'https://github.test',
          GITHUB_RUN_ID: '1234',
          INPUT_FILE: outcome === 'success' ? join(dir, file) : '',
          INPUT_MARKER: '<!-- evalmany-compare -->',
          INPUT_TOKEN: 'dummy',
          INPUT_AUTHOR: 'github-actions[bot]',
        },
        { fetch: github.fetch, write() {} },
      );
      expect(github.comments).toHaveLength(1);
      const body = github.comments[0].body;
      expect(body).toContain(outcome === 'success' ? comparison : 'Not compared');
      expect(body).not.toContain('Gate passed.');
      expect(body).not.toContain('Previous verdict');
    },
  );

  it('check out the action before the comment job runs it, and no other code of the pull request', () => {
    const steps = comment.steps;
    const [checkout] = using(comment, 'actions/checkout@');

    expect(steps.indexOf(checkout)).toBeLessThan(
      steps.findIndex((step) => step.uses === './action'),
    );
    expect(checkout.with['sparse-checkout']).toBe('action');
    expect(steps.filter((step) => step.run !== undefined)).toEqual([]);
  });

  it('selects the PR head and uses its own labels for each replay', () => {
    const [head, base] = using(check, 'actions/checkout@');
    expect(head.with.ref).toBe(
      expression(`${gate} && github.event.pull_request.head.sha || github.sha`),
    );
    expect(base.with.ref).toBe(expression('github.event.pull_request.base.sha'));
    const test = check.steps.find((step) => step.id === 'examples');
    const replay = check.steps.find((step) => step.id === 'base-replay');
    expect(test.env).toMatchObject({
      EVALMANY_REPLAY_SHA: expression(`${gate} && github.event.pull_request.head.sha || ''`),
      EVALMANY_REPLAY_REF: expression(`${gate} && github.event.pull_request.head.ref || ''`),
    });
    expect(replay.env).toMatchObject({
      EVALMANY_REPLAY_SHA: expression('github.event.pull_request.base.sha'),
      EVALMANY_REPLAY_REF: expression('github.event.pull_request.base.ref'),
    });
    expect(replay['working-directory']).toBe(base.with.path);
  });

  it.each(['head-prepare', 'base-replay'])('refuses stale example history in %s', (id) => {
    const dir = scratch('evalmany-stale-repo-');
    const file = 'examples/probe/eval-results/old.jsonl';
    writeFiles(dir, { [file]: 'older history' });
    const step = check.steps.find((candidate) => candidate.id === id);

    const result = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-e', '-c', `pnpm() { :; }\nnode() { :; }\n${step?.run ?? ':'}`],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('fresh eval-results');
    expect(readFileSync(join(dir, file), 'utf8')).toBe('older history');
  });

  it('records the checked-out revision labels rather than the merge labels', async () => {
    const dir = scratch('evalmany-replay-revisions-');
    const head = join(dir, 'head');
    const base = join(dir, 'base');
    const headSha = sampleCommit(head, 'head');
    const baseSha = sampleCommit(base, 'base');
    replayProbe(head);
    replayProbe(base);
    const env = {
      ...process.env,
      CI: 'true',
      GITHUB_SHA: 'f'.repeat(40),
      GITHUB_REF_NAME: '7/merge',
    };
    const headLabels = started(
      runOffline(head, {
        ...env,
        EVALMANY_REPLAY_SHA: headSha,
        EVALMANY_REPLAY_REF: 'topic',
      }),
    );
    expect(headLabels).toEqual({ commit: headSha.slice(0, 7), branch: 'topic', env: 'ci' });

    // An old base has no offline launcher. The pnpm stand-ins check the actual recorded
    // command and environment before starting the probe in that checkout.
    const tools = join(dir, 'tools');
    const pnpm = join(tools, 'pnpm.mjs');
    writeFiles(tools, {
      pnpm: `#!/bin/sh\nexec "${process.execPath.replaceAll('\\', '/')}" "${pnpm.replaceAll('\\', '/')}" "$@"\n`,
      'pnpm.cmd': `@"${process.execPath}" "${pnpm}" %*\r\n`,
      'pnpm.mjs': `
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'sync:python') writeFileSync('.git/python-synced', '');
else if (args[0] !== 'install' && args[0] !== 'build') {
  assert.equal(existsSync('.git/python-synced'), true);
  assert.deepEqual(args, ['--filter=./examples/*', '--workspace-concurrency=1', 'test']);
  assert.equal(process.env.EVALMANY_LIVE, '0');
  assert.equal(process.env.EVALMANY_RECORD, '0');
  assert.equal(process.env.EVALMANY_OFFLINE, '1');
  assert.equal(process.env.OPENROUTER_API_KEY, '');
  await import(new URL('probe.mjs', 'file:///' + process.cwd().replaceAll('\\\\', '/') + '/'));
}
`,
    });
    chmodSync(join(tools, 'pnpm'), 0o755);
    const baseLabels = started(
      spawnSync(
        'bash',
        [
          '--noprofile',
          '--norc',
          '-eo',
          'pipefail',
          '-c',
          check.steps.find((step) => step.id === 'base-replay').run,
        ],
        {
          cwd: base,
          env: {
            ...scratchGit(base, env).env,
            PATH: `${tools}${delimiter}${process.env.PATH}`,
            GITHUB_WORKSPACE: root.replaceAll('\\', '/'),
            EVALMANY_REPLAY_SHA: baseSha,
            EVALMANY_REPLAY_REF: 'main',
            EVALMANY_LIVE: '1',
            EVALMANY_RECORD: '1',
            OPENROUTER_API_KEY: 'dummy',
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ),
    );
    expect(baseLabels).toEqual({ commit: baseSha.slice(0, 7), branch: 'main', env: 'ci' });

    const pull_request = {
      number: 7,
      head: { sha: headSha, repo: { full_name: 'octo/repo' } },
      base: { sha: baseSha },
    };
    writeFiles(dir, {
      'event.json': JSON.stringify({ pull_request }),
      'comparison.md': '# Comparison\n',
    });
    const github = fakeGitHub({ headSha });
    await run(
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: join(dir, 'event.json'),
        GITHUB_REPOSITORY: 'octo/repo',
        GITHUB_API_URL: 'https://api.github.test',
        GITHUB_SERVER_URL: 'https://github.test',
        GITHUB_RUN_ID: '1234',
        INPUT_FILE: join(dir, 'comparison.md'),
        INPUT_MARKER: '<!-- evalmany-compare -->',
        INPUT_TOKEN: 'dummy',
        INPUT_AUTHOR: 'github-actions[bot]',
      },
      { fetch: github.fetch, write() {} },
    );
    expect(github.comments[0].body).toContain(
      `This pull request (\`${headLabels.commit}\`) against its base (\`${baseLabels.commit}\`)`,
    );
  });

  it('preserves event labels outside the comparing leg and refuses a mismatched checkout', () => {
    const dir = join(scratch('evalmany-replay-mismatch-'), 'head');
    const sha = sampleCommit(dir, 'head');
    replayProbe(dir);
    for (const ref of ['main', '7/merge']) {
      expect(
        started(
          runOffline(dir, {
            ...process.env,
            GITHUB_SHA: sha,
            GITHUB_REF_NAME: ref,
            EVALMANY_REPLAY_SHA: '',
          }),
        ),
      ).toMatchObject({ commit: sha.slice(0, 7), branch: ref });
    }
    const noRef = started(
      runOffline(dir, {
        ...process.env,
        GITHUB_REF_NAME: '7/merge',
        EVALMANY_REPLAY_SHA: sha,
        EVALMANY_REPLAY_REF: '',
      }),
    );
    expect(noRef.commit).toBe(sha.slice(0, 7));
    expect(noRef).not.toHaveProperty('branch');
    const wrong = runOffline(dir, { ...process.env, EVALMANY_REPLAY_SHA: 'f'.repeat(40) });
    expect(wrong.status).not.toBe(0);
    expect(wrong.stdout).toBe('');
    expect(wrong.stderr).toContain(`checked out ${sha}`);
  });

  it('keep the failure of the comment from failing the check', () => {
    const [post] = using(comment, './action');

    expect(post['continue-on-error']).toBe(true);
  });

  // A job that lists one right drops every other: without `contents: read`, the checkout of a
  // private repository fails, and `continue-on-error` hides it.
  it('give the comment job the right to read the repository for the checkout, and to write pull requests', () => {
    expect(comment.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
  });
});

// Each language stores its distinct generated workflows once.
describe.each([
  ['TypeScript', 'packages/cli/test/init/workflows'],
  ['Python', 'python/cli/tests/init/workflows'],
])('the workflows that %s evalmany init writes', (_language, directory) => {
  const generated = readWorkflows(join(root, directory));
  const RELEASED_ACTION = /^[^@]+\/action@[0-9a-f]{40}$/;

  it('checks out the head and base commits named by the comment', () => {
    expect(generated.length).toBeGreaterThan(0);
    for (const { name, workflow } of generated) {
      const checkouts = using(workflow.jobs.compare, 'actions/checkout@');
      expect(checkouts[0].with.ref, name).toBe(expression('github.event.pull_request.head.sha'));
      expect(checkouts[1].with.ref, name).toBe(expression('github.event.pull_request.base.sha'));
    }
  });

  it('uploads only this step’s final publication and downloads by that upload’s ID', () => {
    expect(generated.length).toBeGreaterThan(0);
    for (const { name, workflow } of generated) {
      const { compare: job, comment: posting } = workflow.jobs;
      const verdict = job.steps.find((step) => step.id === 'verdict');
      const [upload] = using(job, 'actions/upload-artifact@');
      const [download] = using(posting, 'actions/download-artifact@');
      expect(verdict?.name, name).toBe('Compare with the base');
      expect(job.steps.indexOf(upload), name).toBeGreaterThan(job.steps.indexOf(verdict));
      expect(upload.if, name).toBe(
        expression("!cancelled() && steps.verdict.outputs.comparison != ''"),
      );
      expect(upload.with.path, name).toBe(expression('steps.verdict.outputs.comparison'));
      expect(job.outputs.comparison_artifact, name).toBe(
        expression(`steps.${upload.id}.outputs.artifact-id`),
      );
      expect(download.if, name).toBe(expression("needs.compare.outputs.comparison_artifact != ''"));
      expect(download.with['artifact-ids'], name).toBe(
        expression('needs.compare.outputs.comparison_artifact'),
      );
      expect(download.with.name, name).toBeUndefined();
      const [post] = using(posting, 'evalmany/evalmany/action@');
      expect(post.with.file, name).toBe(downloadFile(download.id));
    }
  });

  it('pass inputs that the manifest has, and each input that it requires', () => {
    const { inputs } = parse(readFileSync(join(root, 'action', 'action.yml'), 'utf8'));
    const required = Object.keys(inputs).filter((name) => inputs[name].required);
    const posts = stepsOf(generated).filter(({ step }) => RELEASED_ACTION.test(step.uses ?? ''));
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.map(({ file }) => file)).toEqual(generated.map(({ name }) => name));
    for (const { file, step } of posts) {
      const given = Object.keys(step.with ?? {});
      expect(
        given.filter((name) => !Object.hasOwn(inputs, name)),
        `${file}: inputs that the manifest lacks`,
      ).toEqual([]);
      expect(
        required.filter((name) => !given.includes(name)),
        `${file}: required inputs that are missing`,
      ).toEqual([]);
    }
  });
});
