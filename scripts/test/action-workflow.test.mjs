import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readWorkflows, stepsOf } from './workflows.mjs';

// check.yml runs the action of this repository from its own path, so the repository is the first
// user of the action. These tests keep the wiring: the path exists, and the comment job gets the
// file that the check job keeps. A broken wiring posts "Not compared" on every pull request, and
// `continue-on-error` on the step hides it from the run.

const root = join(import.meta.dirname, '..', '..');
const workflows = readWorkflows();
const { check, comment } = workflows.find(({ name }) => name === 'check.yml').workflow.jobs;
const using = (job, action) => job.steps.filter((step) => step.uses?.startsWith(action));

describe('the workflows that run the action of this repository', () => {
  it('use only local actions that have a manifest, and check.yml uses ./action', () => {
    const local = stepsOf(workflows)
      .map(({ step }) => step.uses)
      .filter((uses) => uses?.startsWith('./'));

    expect(local).toContain('./action');
    for (const uses of local) expect(existsSync(join(root, uses, 'action.yml')), uses).toBe(true);
  });

  it('give the comment step the file that the check job keeps for it', () => {
    const [upload] = using(check, 'actions/upload-artifact@');
    const [download] = using(comment, 'actions/download-artifact@');
    const [post] = using(comment, './action');

    expect(download.with.name).toBe(upload.with.name);
    expect(post.with.file).toBe(`${download.with.path}/${basename(upload.with.path)}`);
  });

  it('check out the action before the comment job runs it, and no other code of the pull request', () => {
    const steps = comment.steps;
    const [checkout] = using(comment, 'actions/checkout@');

    expect(steps.indexOf(checkout)).toBeLessThan(
      steps.findIndex((step) => step.uses === './action'),
    );
    expect(checkout.with['sparse-checkout']).toBe('action');
    expect(steps.filter((step) => step.run !== undefined)).toEqual([]);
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

// `trialkit init` writes a workflow that pins a release of the action. Its goldens (the files that
// `packages/cli/test/init` expects) must pass inputs that the manifest has, and the required ones.
describe('the workflows that trialkit init writes', () => {
  const goldens = join(root, 'packages', 'cli', 'test', 'init');
  // `owner/repo/action@<40-hex SHA>`, whatever the name of the repository is.
  const RELEASED_ACTION = /^[^@]+\/action@[0-9a-f]{40}$/;
  const expression = (value) => `\${{ ${value} }}`;

  it('checks out the head and base commits named by the comment', () => {
    for (const matrix of [goldens, join(root, 'python', 'cli', 'tests', 'init')]) {
      const folders = readdirSync(matrix, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(matrix, entry.name, 'expected', '.github', 'workflows'))
        .filter(existsSync);
      for (const folder of folders)
        for (const { file, workflow } of readWorkflows(folder)) {
          const checkouts = using(workflow.jobs.compare, 'actions/checkout@');
          expect(checkouts[0].with.ref, file).toBe(
            expression('github.event.pull_request.head.sha'),
          );
          expect(checkouts[1].with.ref, file).toBe(
            expression('github.event.pull_request.base.sha'),
          );
        }
    }
  });

  it('pass inputs that the manifest has, and each input that it requires', () => {
    const { inputs } = parse(readFileSync(join(root, 'action', 'action.yml'), 'utf8'));
    const required = Object.keys(inputs).filter((name) => inputs[name].required);
    const posts = readdirSync(goldens, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(goldens, entry.name, 'expected', '.github', 'workflows'))
      .filter((folder) => existsSync(folder))
      .flatMap((folder) => stepsOf(readWorkflows(folder)))
      .filter(({ step }) => RELEASED_ACTION.test(step.uses ?? ''));

    expect(posts.length).toBeGreaterThan(0);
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
