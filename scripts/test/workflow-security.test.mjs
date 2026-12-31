import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  checkoutProblems,
  pinnedActionProblems,
  readWorkflows,
  scriptInjectionProblems,
  secretProblems,
  stepsOf,
  topLevelPermissionProblems,
  triggerProblems,
  writePermissionProblems,
} from './workflows.mjs';

// The "Known pitfalls" of scripts/AGENTS.md and "Secrets and CI rights" in CONTRIBUTING.md name the
// rules: a full SHA for each `uses:`, `contents: read` at the top, a job of its own for each right,
// no token in `.git/config` unless the job pushes, and inputs through `env:`. The first part of
// this file applies each rule to the workflows of the repository. The second gives each rule a
// workflow that breaks it, so that a rule that stops matching is seen.

// The rights that a job has beyond reading the repository, one job for each right. A new right
// changes this list and the section of CONTRIBUTING.md.
const WRITES = {
  'check.yml': { comment: ['pull-requests'] },
  'compatibility.yml': { issue: ['issues'] },
  'dependency-merge.yml': { merge: ['contents', 'pull-requests'] },
  'evals.yml': { publish: ['contents'] },
  'release.yml': { release: ['contents'], npm: ['id-token'], pypi: ['id-token'] },
};
// The only job that keeps the token in `.git/config`: it pushes to the `eval-history` branch.
const PUSHING = { 'evals.yml': ['publish'] };

const workflows = readWorkflows();

it('keeps the issue token out of dependency probes and installs nothing in the writer', () => {
  const { on, jobs } = workflows.find(({ name }) => name === 'compatibility.yml').workflow;
  expect(Object.keys(on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  expect(jobs.probe.permissions).toBeUndefined();
  expect(jobs.issue.needs).toBe('probe');
  expect(jobs.issue.if).toContain("github.ref == 'refs/heads/main'");
  expect(jobs.issue.steps.filter((step) => step.run).map((step) => step.run)).toEqual([
    'node scripts/compatibility.mjs --publish',
  ]);
  expect(
    jobs.issue.steps.filter((step) => step.uses).map((step) => step.uses.split('@')[0]),
  ).toEqual(['actions/checkout', 'actions/setup-node', 'actions/download-artifact']);
});

describe('dependency maintenance', () => {
  const file = workflows.find(({ name }) => name === 'dependency-merge.yml');
  const { updates } = parse(readFileSync('.github/dependabot.yml', 'utf8'));
  const config = (name) => updates.find((rule) => rule['package-ecosystem'] === name);
  const npm = config('npm');
  it.each([
    ['npm', ['@biomejs/*', 'typescript']],
    ['uv', ['ruff', 'mypy']],
  ])('groups %s checkers separately before the catch-all group', (ecosystem, patterns) => {
    const groups = Object.values(config(ecosystem).groups);
    const checkerIndex = groups.findIndex(
      (group) =>
        group.patterns?.length === patterns.length &&
        patterns.every((pattern) => group.patterns.includes(pattern)) &&
        !group['exclude-patterns']?.length,
    );
    const catchAllIndex = groups.findIndex((group) => group.patterns?.includes('*'));
    expect(checkerIndex).toBeGreaterThanOrEqual(0);
    expect(catchAllIndex).toBeGreaterThan(checkerIndex);
  });
  it('keeps floor fixtures and published ranges out of version edits', () => {
    for (const name of ['npm', 'uv'])
      expect(config(name)?.['versioning-strategy']).toBe('lockfile-only');
    for (const path of globSync('fixtures/*/package.json')) {
      const { dependencies, devDependencies } = JSON.parse(readFileSync(path, 'utf8'));
      const { jest, vitest } = { ...dependencies, ...devDependencies };
      if (/^\d/.test(jest ?? vitest) || jest?.startsWith('^29.'))
        expect(npm['exclude-paths']).toContain(path.replaceAll('\\', '/'));
    }
  });
  it('protects aliased development dependencies', () => {
    for (const path of globSync([
      'package.json',
      'packages/*/package.json',
      'examples/*/package.json',
      'site/package.json',
    ])) {
      const { devDependencies } = JSON.parse(readFileSync(path, 'utf8'));
      for (const [alias, value] of Object.entries(devDependencies ?? {}))
        if (value.startsWith('npm:'))
          expect(npm.ignore).toContainEqual({ 'dependency-name': alias });
    }
  });

  function protectedMerge({ workflow: policy }) {
    expect(policy.on).toEqual({
      pull_request: { branches: ['main'], types: ['opened', 'synchronize', 'reopened'] },
    });
    expect(Object.keys(policy.jobs)).toEqual(['merge']);
    const { steps, ...job } = policy.jobs.merge;
    expect(job.if).toBe(
      "github.event.pull_request.user.login == 'dependabot[bot]' && github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(steps.map((s) => s.uses)).toEqual([
      undefined,
      expect.stringMatching(/^dependabot\/fetch-metadata@[a-f0-9]{40}$/),
      undefined,
      undefined,
    ]);
    expect(steps[0].run).toContain('gh pr merge "$PR" --disable-auto');
    expect(steps[1].with).toBeUndefined();
    expect(steps[1].if).toBe("github.actor == 'dependabot[bot]'");
    expect(steps[2].if).toBe("steps.metadata.outcome == 'success'");
    expect(steps[3].if).toBe("steps.policy.outputs.allow == 'true'");
    expect(steps[3].run).toBe('gh pr merge "$PR" --auto --squash --match-head-commit "$HEAD_SHA"');
  }
  it('checks the new revision without a checkout', () => protectedMerge(file));
  it.each([
    ['true', 'disabled:73\n'],
    ['false', ''],
  ])('revokes auto-merge when enabled is %s', (enabled, expected) => {
    const [reset] = file.workflow.jobs.merge.steps;
    const fakeGh = `
      gh() {
        case "$1 $2" in
          "pr view") printf '%s\\n' "$ENABLED" ;;
          "pr merge") [[ "$3" == "$PR" && "$4" == "--disable-auto" ]] &&
                      printf 'disabled:%s\\n' "$3" ;;
          *) return 99 ;;
        esac
      }
    `;
    const output = execFileSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', `${fakeGh}\n${reset.run}`],
      { env: { ...process.env, BASH_ENV: '', ENABLED: enabled, PR: '73' }, encoding: 'utf8' },
    );
    expect(output).toBe(expected);
  });
  it.each(['author', 'repository', 'verification', 'checkout', 'decision', 'revoke', 'sha'])(
    'rejects a lost %s guard',
    (key) => {
      const copy = structuredClone(file);
      const job = copy.workflow.jobs.merge;
      const [reset, metadata, , merge] = job.steps;
      if (key === 'author') job.if = job.if.split(' && ')[1];
      if (key === 'repository') job.if = job.if.split(' && ')[0];
      if (key === 'verification') metadata.with = { 'skip-verification': true };
      if (key === 'checkout') job.steps.push({ uses: 'actions/checkout' });
      if (key === 'decision') delete merge.if;
      if (key === 'revoke') reset.run = 'true';
      if (key === 'sha') merge.run = merge.run.split(' --match')[0];
      expect(() => protectedMerge(copy)).toThrow();
    },
  );
  it('requires every check on main and only modified lockfiles in minor or patch groups', () => {
    const code = file.workflow.jobs.merge.steps[2].run.split("<<'NODE'\n")[1].split('\nNODE')[0];
    const patch = 'version-update:semver-patch';
    const lock = { filename: 'uv.lock', status: 'modified' };
    const required = ['check', 'build', 'gitleaks', 'dependency-review'];
    const allows = (change, types = [patch], count = 1, checks = required) =>
      execFileSync(process.execPath, ['-e', code], {
        encoding: 'utf8',
        env: {
          ...process.env,
          COUNT: String(count),
          UPDATES: JSON.stringify(types.map((updateType) => ({ updateType }))),
          FILES: JSON.stringify([change]),
          RULES: JSON.stringify([
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: checks.map((context) => ({ context })) },
            },
          ]),
        },
      }).trim() === 'allow=true';
    expect(allows(lock, [patch, 'version-update:semver-minor'])).toBe(true);
    for (const missing of required)
      expect(
        allows(
          lock,
          [patch],
          1,
          required.filter((name) => name !== missing),
        ),
        missing,
      ).toBe(false);
    expect(allows({ ...lock, filename: 'pnpm-lock.yaml' })).toBe(true);
    for (const types of [[], [patch, 'version-update:semver-major'], [undefined]])
      expect(allows(lock, types)).toBe(false);
    expect(allows(lock, [patch], 2)).toBe(false);
    expect(allows({ ...lock, status: 'renamed' })).toBe(false);
    for (const filename of [
      'packages/judge/package.json',
      'python/core/pyproject.toml',
      'scripts/check.mjs',
      '.github/workflows/dependency-merge.yml',
      '.github/workflows/check.yml',
    ])
      expect(allows({ ...lock, filename })).toBe(false);
  });
  it.each(['actions/checkout@main', './action'])('rejects a step that runs %s', (uses) => {
    const copy = structuredClone(file);
    copy.workflow.jobs.merge.steps.push({ uses });
    expect(() => protectedMerge(copy)).toThrow();
  });
});

function guarded(release) {
  expect(release.on).toEqual({
    push: { tags: ['v*'] },
    workflow_dispatch: {
      inputs: {
        restage: {
          type: 'boolean',
          default: false,
          description: expect.any(String),
        },
      },
    },
  });
  const { jobs } = release;
  const names = ['guard', 'build', 'release', 'npm', 'wait-npm', 'pypi'];
  expect(Object.keys(jobs)).toEqual(names);
  expect(jobs.guard.outputs.mode).toBe(`\${{ steps.check.outputs.mode }}`);
  expect(jobs.guard.steps.find((step) => step.id === 'check')).toMatchObject({
    run: 'node scripts/release-publish.mjs guard',
    env: { RELEASE_ENABLED: `\${{ vars.RELEASE_ENABLED }}` },
  });
  expect(jobs.build.if).toBe(
    "needs.guard.outputs.mode == 'new' || needs.guard.outputs.mode == 'dry'",
  );
  for (const [index, name] of names.entries()) {
    const job = jobs[name];
    const writer = Object.hasOwn(WRITES['release.yml'], name);
    expect(job.environment).toBe(writer ? name : undefined);
    expect(job.permissions?.['id-token']).toBe(
      ['npm', 'pypi'].includes(name) ? 'write' : undefined,
    );
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    if (index >= 2) {
      expect(job.needs).toEqual(['guard', names[index - 1]]);
      const previous =
        name === 'release'
          ? "(needs.build.result == 'success' || (needs.guard.outputs.mode == 'resume' && needs.build.result == 'skipped'))"
          : `needs.${names[index - 1]}.result == 'success'`;
      expect(job.if).toBe(
        `!cancelled() && vars.RELEASE_ENABLED == 'true' && (needs.guard.outputs.mode == 'new' || needs.guard.outputs.mode == 'resume') && ${previous}`,
      );
    }
    const steps = job.steps.map((step) => step.run ?? step.uses.split('@')[0]);
    const tools = ['actions/checkout', 'actions/setup-node'];
    const run = `node scripts/release-publish.mjs ${name}`;
    const allowed = {
      guard: [...tools, run],
      build: [
        'actions/checkout',
        'pnpm/action-setup',
        'actions/setup-node',
        'astral-sh/setup-uv',
        'pnpm install --frozen-lockfile',
        'pnpm sync:python',
        'pnpm release:dry',
        'actions/upload-artifact',
      ],
      release: [...tools, 'actions/download-artifact', run],
      npm: [...tools, run],
      'wait-npm': [...tools, run],
      pypi: [
        ...tools,
        run,
        'pypa/gh-action-pypi-publish',
        'node scripts/release-publish.mjs verify',
      ],
    };
    expect(steps).toEqual(allowed[name]);
  }
  const publish = jobs.pypi.steps.find((step) => step.uses?.startsWith('pypa/'));
  expect(publish.with).toEqual({ 'packages-dir': 'dist/pypi/' });
  expect(publish.if).toBe("steps.prepare.outputs.upload == 'true'");
}

const releaseWorkflow = workflows.find((file) => file.name === 'release.yml').workflow;
it('limits release writes to the reviewed tag path and keeps rehearsal read-only', () => {
  guarded(releaseWorkflow);
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(scripts['release:dry']).toBe('node scripts/release.mjs');
  expect(scripts['prerelease:dry'] ?? scripts['postrelease:dry']).toBeUndefined();
  // The rehearsal has no registry writer. Network reads use fetch's default GET.
  const writePath =
    /\b(?:publish|upload|twine|NPM_TOKEN|NODE_AUTH_TOKEN|UV_PUBLISH_TOKEN|gh\W+release|git\W+(?:push|tag))\b|\bmethod['"]?\s*[:=](?!\s*['"]GET['"])|\b(?:requests|httpx|axios)\.(?!get\b)\w+\(|['"](?:POST|PUT|PATCH|DELETE|OPTIONS)['"]/;
  const sources = new Map(
    globSync('scripts/release*')
      .filter((path) => !path.endsWith('release-publish.mjs'))
      .map((path) => [path.replaceAll('\\', '/'), readFileSync(path, 'utf8')]),
  );
  for (const [path, source] of sources) expect(source, path).not.toMatch(writePath);
  for (const [path, mutation] of [
    ['scripts/release.mjs', `execFile('npm', ['publish', file])`],
    ['scripts/release-plan.mjs', `fetch(url, { method: 'PUT', body })`],
  ]) {
    expect(sources.has(path)).toBe(true);
    expect(`${sources.get(path)}\n${mutation}`).toMatch(writePath);
  }
});

it.each([
  [
    'pull_request',
    (w) => {
      w.on.pull_request = null;
    },
  ],
  [
    'schedule',
    (w) => {
      w.on.schedule = [];
    },
  ],
  ['an extra publisher', (w) => w.jobs.build.steps.push({ run: 'npm publish' })],
  [
    'building on resume',
    (w) => {
      w.jobs.build.if = 'always()';
    },
  ],
  [
    'an extra environment',
    (w) => {
      w.jobs.guard.environment = 'release';
    },
  ],
  [
    'an extra OIDC right',
    (w) => {
      w.jobs.release.permissions['id-token'] = 'write';
    },
  ],
  [
    'a missing gate',
    (w) => {
      w.jobs.release.if = 'always()';
    },
  ],
  [
    'a missing switch',
    (w) => {
      w.jobs.npm.if = w.jobs.npm.if.replace("vars.RELEASE_ENABLED == 'true'", 'true');
    },
  ],
  [
    'a missing tag check',
    (w) => {
      w.jobs.pypi.if = w.jobs.pypi.if.replace("needs.guard.outputs.mode == 'new'", 'true');
    },
  ],
  [
    'a skipped barrier',
    (w) => {
      w.jobs.pypi.needs = ['guard', 'npm'];
    },
  ],
  ['an install', (w) => w.jobs.npm.steps.push({ run: 'pnpm install' })],
  [
    'skipping existing bytes',
    (w) => {
      w.jobs.pypi.steps.find((s) => s.uses?.startsWith('pypa/')).with['skip-existing'] = true;
    },
  ],
])('rejects %s on the release path', (_, mutate) => {
  const copy = structuredClone(releaseWorkflow);
  mutate(copy);
  expect(() => guarded(copy)).toThrow();
});

describe('the workflows of the repository', () => {
  it('are read: the rules below have something to check', () => {
    expect(workflows.map(({ name }) => name)).toContain('check.yml');
    expect(stepsOf(workflows).length).toBeGreaterThan(30);
  });

  it('pin each action to a full commit SHA', () => {
    expect(workflows.flatMap(pinnedActionProblems)).toEqual([]);
  });

  it('can read the repository and nothing else, until a job asks for more', () => {
    expect(workflows.flatMap(topLevelPermissionProblems)).toEqual([]);
    expect(workflows.flatMap((file) => writePermissionProblems(file, WRITES))).toEqual([]);
  });

  it('keep the token out of .git/config, except in the job that pushes', () => {
    expect(workflows.flatMap((file) => checkoutProblems(file, PUSHING))).toEqual([]);
  });

  it('pass no expression of a workflow into a script', () => {
    expect(workflows.flatMap(scriptInjectionProblems)).toEqual([]);
  });

  it('limits paid secrets to the eval step', () => {
    expect(workflows.flatMap(secretProblems)).toEqual([]);
    const evalFile = workflows.find(({ name }) => name === 'evals.yml');
    const steps = evalFile.workflow.jobs.eval.steps.filter(({ name }) => name === 'Run the eval');
    expect(steps).toHaveLength(1);
    const [step] = steps;
    expect(step.env.OPENROUTER_API_KEY).toBe(`\${{ secrets.OPENROUTER_API_KEY }}`);
  });

  it('keeps privileged triggers away from PR code', () => {
    expect(workflows.flatMap(triggerProblems)).toEqual([]);
  });

  it('runs the paid eval and its dependent jobs on main only', () => {
    const { jobs } = workflows.find(({ name }) => name === 'evals.yml').workflow;
    expect(jobs.eval.if).toBe("github.ref == 'refs/heads/main'");
    expect(jobs.publish.needs).toBe('eval');
    expect(jobs.publish.if).toBe(`\${{ !cancelled() && github.ref == 'refs/heads/main' }}`);
    expect(jobs.report.needs).toBe('publish');
    expect(jobs.report.if).toBe(
      `\${{ !cancelled() && github.ref == 'refs/heads/main' && needs.publish.result == 'success' }}`,
    );
  });
});

describe('the secret and trigger boundary', () => {
  it('rejects a paid secret added to a copy of check.yml', () => {
    const copy = structuredClone(workflows.find(({ name }) => name === 'check.yml'));
    copy.workflow.jobs.check.env.LEAKED = `\${{ secrets.OPENROUTER_API_KEY }}`;
    expect(secretProblems(copy)).toHaveLength(1);
  });

  it('rejects a paid secret moved from the eval step to its job', () => {
    const copy = structuredClone(workflows.find(({ name }) => name === 'evals.yml'));
    const job = copy.workflow.jobs.eval;
    const step = job.steps.find(({ name }) => name === 'Run the eval');
    job.env = { OPENROUTER_API_KEY: step.env.OPENROUTER_API_KEY };
    delete step.env.OPENROUTER_API_KEY;
    expect(secretProblems(copy)).toHaveLength(1);
  });

  it.each(['check.yml', 'evals.yml'])('rejects job-level access to all secrets in %s', (name) => {
    const copy = structuredClone(workflows.find((file) => file.name === name));
    const job = name === 'check.yml' ? copy.workflow.jobs.check : copy.workflow.jobs.eval;
    job.env = { CONTEXT: `\${{ toJSON(secrets) }}` };
    expect(secretProblems(copy)).toEqual([expect.stringContaining('env.CONTEXT')]);
  });

  it('recognizes context names but ignores quoted text and unrelated properties', () => {
    const copy = structuredClone(workflows.find(({ name }) => name === 'check.yml'));
    const job = copy.workflow.jobs.check;
    job.if = "contains(github.event.head_commit.message, 'secrets')";
    job.env = { LABEL: `\${{ 'secrets' }} \${{ github.event.client_payload.secrets }}` };
    expect(secretProblems(copy)).toEqual([]);
    job.env.LABEL = `\${{ format('it''s }}', secrets.FIRST_KEY, secrets['SECOND_KEY']) }}`;
    expect(secretProblems(copy)).toEqual([
      expect.stringContaining('env.LABEL: secrets.FIRST_KEY'),
      expect.stringContaining("env.LABEL: secrets['SECOND_KEY']"),
    ]);
  });

  it('rejects other secrets, including bracket access, outside the eval step', () => {
    const copy = structuredClone(workflows.find(({ name }) => name === 'evals.yml'));
    copy.workflow.jobs.publish.env = { SECRET: `\${{ secrets['OTHER_KEY'] }}` };
    expect(secretProblems(copy)).toHaveLength(1);
    copy.workflow.jobs.publish.env.SECRET = `\${{ secrets.GITHUB_TOKEN }}`;
    expect(secretProblems(copy)).toEqual([]);
    copy.workflow.jobs.publish.secrets = 'inherit';
    expect(secretProblems(copy)).toHaveLength(1);
  });

  it.each(['pull_request_target', 'workflow_run'])('rejects %s on a copy of check.yml', (event) => {
    const copy = structuredClone(workflows.find(({ name }) => name === 'check.yml'));
    copy.workflow.on[event] = copy.workflow.on.pull_request;
    delete copy.workflow.on.pull_request;
    expect(triggerProblems(copy)).toHaveLength(1);
  });
});

// Dependency review fails on every pull request of a private repository without GitHub Advanced
// Security, so its job runs only when the repository is public.
const PUBLIC_ONLY = `\${{ !github.event.repository.private }}`;
const publicOnlyProblems = ({ name, workflow: { jobs } }) =>
  jobs['dependency-review'].if === PUBLIC_ONLY
    ? []
    : [`${name}: the dependency-review job must have if: ${PUBLIC_ONLY}`];

describe('the dependency review workflow', () => {
  const file = workflows.find(({ name }) => name === 'dependency-review.yml');

  it('runs on pull requests and only while the repository is public', () => {
    expect(file.workflow.on).toHaveProperty('pull_request');
    expect(publicOnlyProblems(file)).toEqual([]);
  });

  it('rejects a job without the public-repository condition', () => {
    const copy = structuredClone(file);
    delete copy.workflow.jobs['dependency-review'].if;
    expect(publicOnlyProblems(copy)).toHaveLength(1);
    copy.workflow.jobs['dependency-review'].if = `\${{ github.event.repository.private }}`;
    expect(publicOnlyProblems(copy)).toHaveLength(1);
  });

  it('fails on moderate vulnerabilities in every dependency scope', () => {
    const [step] = file.workflow.jobs['dependency-review'].steps;
    expect(step.uses).toMatch(/^actions\/dependency-review-action@/);
    // The whole object, so an input that turns the check off fails here.
    expect(step.with).toEqual({
      'fail-on-severity': 'moderate',
      'fail-on-scopes': 'runtime, development, unknown',
    });
  });
});

/** A workflow of `x.yml` from its text. */
const workflow = (text) => ({ name: 'x.yml', workflow: parse(text) });
const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';

describe('the rule that pins each action', () => {
  it.each([
    ['a tag', 'actions/checkout@v5'],
    ['a branch', 'actions/checkout@main'],
    ['a short SHA', 'actions/checkout@3d3c42e'],
    ['a SHA of 41 characters', `actions/checkout@${SHA}0`],
    ['no version', 'actions/checkout'],
  ])('finds an action that names %s', (_name, uses) => {
    const file = workflow(`jobs:\n  a:\n    steps:\n      - uses: ${uses}\n`);

    expect(pinnedActionProblems(file)).toEqual([
      `x.yml job a step 1: "${uses}" is not pinned to a full commit SHA`,
    ]);
  });

  it('finds a reusable workflow that a job names by a branch', () => {
    const file = workflow('jobs:\n  a:\n    uses: owner/repo/.github/workflows/w.yml@main\n');

    expect(pinnedActionProblems(file)).toEqual([
      'x.yml job a: "owner/repo/.github/workflows/w.yml@main" is not pinned to a full commit SHA',
    ]);
  });

  it('accepts a full SHA with a version in a comment, and an action of the repository', () => {
    const file = workflow(
      `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${SHA} # v7.0.1\n      - uses: ./.github/actions/mine\n      - run: ls\n`,
    );

    expect(pinnedActionProblems(file)).toEqual([]);
  });
});

describe('the rule for the permissions of a workflow', () => {
  it.each([
    ['none', 'on: push\njobs: {}\n', 'undefined'],
    ['every right', 'permissions: write-all\n', '"write-all"'],
    ['contents: write', 'permissions:\n  contents: write\n', '{"contents":"write"}'],
    [
      'another right to read',
      'permissions:\n  contents: read\n  issues: read\n',
      '{"contents":"read","issues":"read"}',
    ],
    ['none at all', 'permissions: {}\n', '{}'],
  ])('finds %s at the top', (_name, text, shown) => {
    expect(topLevelPermissionProblems(workflow(text))).toEqual([
      `x.yml: the top-level permissions must be "contents: read", not ${shown}`,
    ]);
  });

  it('accepts contents: read alone', () => {
    expect(topLevelPermissionProblems(workflow('permissions:\n  contents: read\n'))).toEqual([]);
  });

  it('finds a right to write in a job that is not allowed it, and permissions that give all', () => {
    const file = workflow(
      [
        'jobs:',
        '  comment:',
        '    permissions:',
        '      pull-requests: write',
        '      contents: read',
        '  build:',
        '    permissions:',
        '      contents: write',
        '  all:',
        '    permissions: write-all',
        '',
      ].join('\n'),
    );

    expect(writePermissionProblems(file, { 'x.yml': { comment: ['pull-requests'] } })).toEqual([
      'x.yml job build: permission contents: write is not allowed to this job',
      'x.yml job all: permissions "write-all" gives every right; list each one',
    ]);
  });
});

describe('the rule for the token of a checkout', () => {
  const checkout = (extra) =>
    `jobs:\n  build:\n    steps:\n      - uses: actions/checkout@${SHA}\n${extra}`;

  it('finds a checkout that keeps the token, and one that sets it to true', () => {
    const message =
      'x.yml job build: actions/checkout keeps the token; add persist-credentials: false';

    expect(checkoutProblems(workflow(checkout('')))).toEqual([message]);
    expect(
      checkoutProblems(workflow(checkout('        with:\n          persist-credentials: true\n'))),
    ).toEqual([message]);
  });

  it('accepts persist-credentials: false', () => {
    const file = workflow(checkout('        with:\n          persist-credentials: false\n'));

    expect(checkoutProblems(file)).toEqual([]);
  });

  it('accepts the token in the job that is named, has contents: write and pushes', () => {
    const file = workflow(
      `${checkout('')}      - run: git push origin eval-history\n    permissions:\n      contents: write\n`,
    );

    expect(checkoutProblems(file, { 'x.yml': ['build'] })).toEqual([]);
  });

  it('finds the token in a named job that does not push, or has no right to', () => {
    const noPush = workflow(`${checkout('')}    permissions:\n      contents: write\n`);
    const noRight = workflow(`${checkout('')}      - run: git push\n`);
    const message =
      'x.yml job build: keeps the token, but the job does not push with contents: write';

    expect(checkoutProblems(noPush, { 'x.yml': ['build'] })).toEqual([message]);
    expect(checkoutProblems(noRight, { 'x.yml': ['build'] })).toEqual([message]);
  });
});

describe('the rule for the scripts', () => {
  /** An expression of a workflow, `${{ text }}`. */
  const expression = (text) => `\${{ ${text} }}`;

  it.each([
    ['an input', `echo "${expression('inputs.models')}"`],
    ['a field of the event', `echo "${expression('github.event.pull_request.title')}"`],
    ['the output of a step', `echo ${expression('steps.base.outputs.path')}`],
  ])('finds %s in a script', (_name, run) => {
    const file = workflow(
      `jobs:\n  a:\n    steps:\n      - run: ls\n      - run: |\n          ${run}\n`,
    );

    expect(scriptInjectionProblems(file)).toEqual([
      `x.yml job a step 2: a run script has a \${{ }} expression; pass it through env:`,
    ]);
  });

  it('accepts an expression in env, and a variable of the shell in the script', () => {
    const file = workflow(
      [
        'env:',
        `  MODELS: ${expression('inputs.models')}`,
        'jobs:',
        '  a:',
        '    steps:',
        '      - env:',
        `          TITLE: ${expression('github.event.pull_request.title')}`,
        '        run: echo "$TITLE $MODELS"',
        '',
      ].join('\n'),
    );

    expect(scriptInjectionProblems(file)).toEqual([]);
  });
});
