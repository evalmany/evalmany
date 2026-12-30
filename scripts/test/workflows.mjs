// The workflows of the repository, parsed, and the rules of CONTRIBUTING.md ("Secrets and CI
// rights") and scripts/AGENTS.md as functions of one parsed workflow. `ci-pins.test.mjs` and
// `workflow-security.test.mjs` use them: the first reads the tools and the floors from the parsed
// steps, the second gives each rule a workflow that breaks it.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const folder = join(import.meta.dirname, '..', '..', '.github', 'workflows');

/** Each workflow file of the repository, as `{ name, workflow }`: the parsed YAML, in the order of the names. */
export function readWorkflows(directory = folder) {
  return readdirSync(directory)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => ({ name, workflow: parse(readFileSync(join(directory, name), 'utf8')) }));
}

/** Each step of each job of the workflows, as `{ file, jobId, job, index, step }`. */
export function stepsOf(workflows) {
  return workflows.flatMap(({ name, workflow }) =>
    Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) =>
      (job.steps ?? []).map((step, index) => ({ file: name, jobId, job, index, step })),
    ),
  );
}

/** The steps that use the action `action` (`actions/checkout`), whatever its version. */
export function stepsUsing(workflows, action) {
  return stepsOf(workflows).filter(({ step }) => step.uses?.startsWith(`${action}@`));
}

const FULL_SHA = /^[^@\s]+@[0-9a-f]{40}$/;

/** Every `uses:` of a job or a step names a full commit SHA: a tag can move. A local path is fine. */
export function pinnedActionProblems({ name, workflow }) {
  const uses = Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) => [
    ...(job.uses ? [{ where: `${name} job ${jobId}`, uses: job.uses }] : []),
    ...(job.steps ?? []).flatMap((step, index) =>
      step.uses ? [{ where: `${name} job ${jobId} step ${index + 1}`, uses: step.uses }] : [],
    ),
  ]);
  return uses
    .filter(({ uses: action }) => !(action.startsWith('./') || FULL_SHA.test(action)))
    .map(({ where, uses: action }) => `${where}: "${action}" is not pinned to a full commit SHA`);
}

/** The permissions of the whole workflow are `contents: read`: each right beyond it belongs to a job. */
export function topLevelPermissionProblems({ name, workflow }) {
  const permissions = workflow.permissions;
  const readOnly =
    permissions !== null &&
    typeof permissions === 'object' &&
    Object.keys(permissions).length === 1 &&
    permissions.contents === 'read';
  return readOnly
    ? []
    : [
        `${name}: the top-level permissions must be "contents: read", not ${JSON.stringify(permissions)}`,
      ];
}

/**
 * Each right to write that a job has (`jobs.<id>.permissions`) is one that `allowed` lists for that
 * file and job, as `{ 'check.yml': { comment: ['pull-requests'] } }`. A job of its own for each
 * right keeps the other jobs read-only; a new right changes this list and CONTRIBUTING.md.
 */
export function writePermissionProblems({ name, workflow }, allowed = {}) {
  return Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) => {
    const permissions = job.permissions;
    if (typeof permissions === 'string') {
      return [
        `${name} job ${jobId}: permissions "${permissions}" gives every right; list each one`,
      ];
    }
    return Object.entries(permissions ?? {})
      .filter(([right, level]) => level === 'write' && !allowed[name]?.[jobId]?.includes(right))
      .map(
        ([right]) => `${name} job ${jobId}: permission ${right}: write is not allowed to this job`,
      );
  });
}

/**
 * Each checkout has `persist-credentials: false`: the token stays out of `.git/config` while the
 * steps run code of a pull request. A job that pushes needs the token, so only a job named in
 * `pushing` may keep it, and that job must have `contents: write` and a `git push` in a script.
 */
export function checkoutProblems({ name, workflow }, pushing = {}) {
  return Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) => {
    const keeps = (job.steps ?? []).filter(
      (step) =>
        step.uses?.startsWith('actions/checkout@') && step.with?.['persist-credentials'] !== false,
    );
    if (keeps.length === 0) return [];
    if (!pushing[name]?.includes(jobId)) {
      return [
        `${name} job ${jobId}: actions/checkout keeps the token; add persist-credentials: false`,
      ];
    }
    const pushes = (job.steps ?? []).some((step) => /\bgit\b[^\n]*\bpush\b/.test(step.run ?? ''));
    return job.permissions?.contents === 'write' && pushes
      ? []
      : [`${name} job ${jobId}: keeps the token, but the job does not push with contents: write`];
  });
}

/**
 * No script (`run:`) has an expression `${{ ... }}`. The text of an input, an event or a step
 * output would become a part of the script. Pass it through `env:`, and read the variable.
 */
export function scriptInjectionProblems({ name, workflow }) {
  return Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) =>
    (job.steps ?? [])
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => typeof step.run === 'string' && step.run.includes('${{'))
      .map(
        ({ index }) =>
          `${name} job ${jobId} step ${index + 1}: a run script has a \${{ }} expression; pass it through env:`,
      ),
  );
}

// Actions strings use single quotes and escape a quote by doubling it. Consume the
// whole string before looking for a property name or an expression delimiter.
function* expressionTokens(text, implicit) {
  const tokens = /'(?:[^']|'')*'|[\w-]+|\}\}|\s+|./gsy;
  let index = 0;
  while (index < text.length) {
    if (!implicit) {
      const start = text.indexOf('${{', index);
      if (start < 0) return;
      index = start + 3;
    }
    const expression = [];
    tokens.lastIndex = index;
    while (tokens.lastIndex < text.length) {
      const [token] = tokens.exec(text);
      index = tokens.lastIndex;
      if (!implicit && token === '}}') break;
      if (token.trim()) expression.push(token);
    }
    yield expression;
  }
}

/** Show a static key by name, but do not copy a dynamic index expression into the log. */
function secretReference(tokens, index) {
  const [context, access, key, end] = tokens.slice(index, index + 4);
  if (access === '.' && key) return `${context}.${key}`;
  if (access === '[' && end === ']' && /^'[\w-]+'$/.test(key)) return `${context}[${key}]`;
  return context;
}

function paidSecrets(text, implicit) {
  const found = [];
  for (const tokens of expressionTokens(text, implicit)) {
    for (const [index, token] of tokens.entries()) {
      if (token.toLowerCase() !== 'secrets' || tokens[index - 1] === '.') continue;
      const reference = secretReference(tokens, index);
      if (!/^secrets(?:\.GITHUB_TOKEN|\['GITHUB_TOKEN'\])$/i.test(reference)) found.push(reference);
    }
  }
  return found;
}

function isPaidEvalStep(name, workflow, path) {
  return (
    name === 'evals.yml' &&
    path[0] === 'jobs' &&
    path[1] === 'eval' &&
    path[2] === 'steps' &&
    workflow.jobs.eval.steps.findIndex((step) => step.name === 'Run the eval') === Number(path[3])
  );
}

/** Secrets other than the default token belong only to the paid eval step. */
export function secretProblems({ name, workflow }) {
  const problems = [];
  function visit(value, path) {
    if (typeof value === 'string') {
      if (!isPaidEvalStep(name, workflow, path)) {
        for (const reference of paidSecrets(value, path.at(-1) === 'if')) {
          problems.push(`${name} ${path.join('.')}: ${reference}`);
        }
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
  }
  visit(workflow, []);
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.secrets === 'inherit') problems.push(`${name} job ${jobId}: inherits all secrets`);
  }
  return problems;
}

/** Privileged PR and workflow-run events must not run repository code. */
export function triggerProblems({ name, workflow }) {
  const trigger = workflow.on;
  let events = Object.keys(trigger ?? {});
  if (typeof trigger === 'string') events = [trigger];
  else if (Array.isArray(trigger)) events = trigger;
  // workflow-security checks this job's guards, steps and file policy separately.
  if (name === 'dependency-merge.yml' && events.length === 1 && events[0] === 'pull_request_target')
    return [];
  return events
    .filter((event) => ['pull_request_target', 'workflow_run'].includes(event))
    .map((event) => `${name}: forbidden trigger ${event}`);
}
