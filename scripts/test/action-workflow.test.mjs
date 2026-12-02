import { existsSync, readFileSync } from 'node:fs';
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

// Each language stores its distinct generated workflows once.
describe.each([
  ['TypeScript', 'packages/cli/test/init/workflows'],
  ['Python', 'python/cli/tests/init/workflows'],
])('the workflows that %s trialkit init writes', (_language, directory) => {
  const generated = readWorkflows(join(root, directory));
  const RELEASED_ACTION = /^[^@]+\/action@[0-9a-f]{40}$/;
  const expression = (value) => `\${{ ${value} }}`;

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
