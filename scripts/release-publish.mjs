import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from './child-process.mjs';
import { publishedPackages } from './published-packages.mjs';
import { plan, registryState, repository, verifyBundle } from './release-plan.mjs';

const dir = 'dist/release';
const api = `repos/${repository}`;
const gh = (...args) => execFile('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const read = (file) => readFileSync(file, 'utf8');
const output = (env, line) => appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
function report(env, line) {
  console.log(line);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
}

function checkVersions(version) {
  for (const { pkg } of publishedPackages()) {
    assert.equal(pkg.version, version, `${pkg.name} version differs from tag`);
  }
  for (const file of globSync('python/*/pyproject.toml')) {
    const toml = read(file);
    assert.equal(
      /^version = "(.+)"$/m.exec(toml)?.[1],
      version.replace('-alpha.', 'a'),
      `${file} version differs from tag`,
    );
  }
}

function bundle(env, version) {
  const manifest = verifyBundle(dir);
  assert.equal(manifest.commit, env.GITHUB_SHA, 'Bundle commit differs from tag');
  assert.equal(manifest.version, version, 'Bundle version differs from tag');
  return manifest;
}

function current(tag) {
  const pages = JSON.parse(gh('api', `${api}/releases?per_page=100`, '--paginate', '--slurp'));
  const matches = pages.flat().filter((r) => r.tag_name === tag);
  assert(matches.length <= 1, `Multiple releases for ${tag}`);
  return matches[0];
}

function notes(version) {
  const sections = read('CHANGELOG.md').split(/^## /m).slice(1);
  const entry = sections.find((s) => s.split(/\s/, 1)[0] === version);
  const body = entry?.split('\n').slice(1).join('\n').trim();
  assert(body, `Add CHANGELOG.md notes for ${version}`);
  return body;
}

function guard(env, version) {
  const ref = `${env.GITHUB_REF}^{commit}`;
  assert.equal(
    execFile('git', ['rev-parse', '--verify', ref], { encoding: 'utf8' }).trim(),
    env.GITHUB_SHA,
    'Tag commit changed',
  );
  execFile('git', ['merge-base', '--is-ancestor', env.GITHUB_SHA, 'origin/main']);
  checkVersions(version);
  notes(version);
  const existing = current(`v${version}`);
  output(env, `mode=${existing && !existing.draft ? 'resume' : 'new'}`);
}

function release(env, tag, version) {
  const reviews = JSON.parse(gh('api', `${api}/actions/runs/${env.GITHUB_RUN_ID}/approvals`));
  assert(
    reviews.some(
      (r) =>
        r.state === 'approved' &&
        r.user.login === 'lzehrung' &&
        r.environments.some((e) => e.name === 'release'),
    ),
    'Missing release approval',
  );
  let existing = current(tag);
  if (!existing || existing.draft) {
    bundle(env, version);
    if (existing) gh('api', '--method', 'DELETE', `${api}/releases/${existing.id}`);
    execFile(
      'gh',
      [
        'release',
        'create',
        tag,
        '--verify-tag',
        '--draft',
        `--prerelease=${version.includes('-')}`,
        '--notes-file',
        '-',
        ...readdirSync(dir).map((file) => `${dir}/${file}`),
      ],
      { input: notes(version) },
    );
    gh('release', 'edit', tag, '--draft=false');
    existing = current(tag);
    output(env, `created=${env.GITHUB_RUN_ATTEMPT}`);
  }
  assert(existing?.immutable && !existing.draft, `${tag} must be an immutable public release`);
  gh('release', 'verify', tag);
  report(env, `Verified immutable GitHub release ${tag}. Registry checks pending.`);
}

async function stage(env, manifest, bases) {
  if (
    env.CREATED === env.GITHUB_RUN_ATTEMPT ||
    (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.RESTAGE === 'true')
  ) {
    const { submit } = plan(manifest, await registryState(manifest, bases, true));
    for (const {
      name,
      files: [{ file }],
    } of manifest.packages) {
      if (!submit.includes(file)) continue;
      try {
        const result = execFile(
          'npm',
          [
            'stage',
            'publish',
            resolve(dir, file),
            '--access',
            'public',
            '--tag',
            'latest',
            '--ignore-scripts',
            '--provenance',
            '--json',
          ],
          { encoding: 'utf8' },
        );
        const { stageId, shasum } = JSON.parse(result)[name];
        assert(stageId, 'No stage receipt');
        report(env, `${name}@${manifest.version}: ${stageId} ${shasum ?? ''}`);
      } catch (error) {
        report(env, `${name} stage failed: ${error.message}`);
      }
    }
  }
  report(
    env,
    'Review the matching versions in Staged Packages on npmjs.com. Approve the batch with 2FA.',
  );
}

export async function waitForNpm(manifest, bases, now = Date.now, sleep = delay) {
  const deadline = now() + 3600000;
  for (;;) {
    const state = await registryState(manifest, bases);
    const missing = manifest.packages.filter((p) => !state.has(p.files[0].file)).map((p) => p.name);
    if (!missing.length) return;
    if (now() >= deadline)
      throw new Error(
        `Waiting for ${missing.join(', ')}. Check npm, then gh workflow run release.yml --ref v${manifest.version}`,
      );
    await sleep(Math.min(60000, deadline - now()));
  }
}

async function registries(command, env, version, bases) {
  if (command !== 'verify') {
    gh('release', 'download', `v${version}`, '--dir', dir);
    gh('release', 'verify-asset', `v${version}`, `${dir}/manifest.json`);
  }
  const manifest = bundle(env, version);
  const npm = { version, packages: manifest.packages.filter((p) => p.registry === 'npm') };
  if (command === 'npm') return stage(env, npm, bases);
  if (command === 'wait-npm') {
    await waitForNpm(npm, bases);
    return report(env, `Verified npm ${version}, latest and provenance.`);
  }
  const { submit } = plan(manifest, await registryState(manifest, bases));
  if (command === 'verify') {
    assert(!submit.length, `Not verified: ${submit.join(', ')}`);
    return report(env, `Verified npm and PyPI files and provenance for v${version}.`);
  }
  assert.equal(command, 'pypi');
  const missing = npm.packages.filter((p) => submit.includes(p.files[0].file));
  assert(!missing.length, `Incomplete npm release: ${missing.map((p) => p.name).join(', ')}`);
  if (submit.length) {
    mkdirSync('dist/pypi');
    for (const file of submit) copyFileSync(`${dir}/${file}`, `dist/pypi/${file}`);
    output(env, 'upload=true');
  }
}

export async function run(command, env, bases) {
  const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  if (
    command === 'guard' &&
    (env.RELEASE_ENABLED !== 'true' || (manual && env.GITHUB_REF.startsWith('refs/heads/')))
  ) {
    report(
      env,
      manual
        ? 'Rehearsal only: publishing requires an enabled tag run.'
        : 'Publishing disabled: set RELEASE_ENABLED to true after setup.',
    );
    return output(env, `mode=${manual ? 'dry' : 'off'}`);
  }
  assert.equal(env.GITHUB_REPOSITORY, repository, 'Wrong release repository');
  const version =
    /^refs\/tags\/v((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-alpha\.(?:0|[1-9]\d*))?)$/.exec(
      env.GITHUB_REF,
    )?.[1];
  assert(version, `Invalid release tag ${env.GITHUB_REF}`);
  if (command === 'guard') return guard(env, version);
  if (command === 'release') return release(env, `v${version}`, version);
  return registries(command, env, version, bases);
}

if (import.meta.main) {
  assert(process.env.GITHUB_ACTIONS === 'true', 'Run the release workflow on GitHub');
  try {
    await run(process.argv[2], process.env, {
      npm: 'https://registry.npmjs.org/',
      pypi: 'https://pypi.org/',
    });
  } catch (error) {
    report(process.env, `Release stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
