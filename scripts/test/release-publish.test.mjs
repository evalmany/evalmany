import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../release-publish.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

const root = process.cwd();
const sha = 'b'.repeat(40);
const version = '0.1.0-alpha.1';
const tag = `v${version}`;
const repository = 'evalmany/evalmany';
const env = {
  GITHUB_REF: `refs/tags/${tag}`,
  GITHUB_SHA: sha,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: repository,
  GITHUB_OUTPUT: 'outputs',
  GITHUB_STEP_SUMMARY: 'summary',
  RELEASE_ENABLED: 'true',
  GITHUB_RUN_ID: '10',
  GITHUB_RUN_ATTEMPT: '1',
};
function clock(tick) {
  let elapsed = 0;
  return {
    now: () => elapsed,
    sleep: vi.fn(async (ms) => {
      elapsed += ms;
      tick?.(elapsed);
    }),
  };
}
const read = (file) => readFileSync(file, 'utf8');
const write = (file, data) => writeFileSync(file, JSON.stringify(data));
const artifact = (name) => ({
  file: name,
  size: name.length,
  sha256: createHash('sha256').update(name).digest('hex'),
});
const npm = ['@evalmany/core', 'evalmany'].map((name, i) => ({
  name,
  version,
  registry: 'npm',
  needs: i ? ['@evalmany/core'] : [],
  files: [artifact(i ? 'cli.tgz' : 'core.tgz')],
}));
const py = {
  name: 'evalmany',
  version: '0.1.0a1',
  registry: 'pypi',
  needs: [],
  files: [artifact('py.tar.gz'), artifact('py.whl')],
};
const manifest = { commit: sha, version, packages: [...npm, py] };
const release = { tag_name: tag, id: 123, draft: false, immutable: true };
const assets = Object.fromEntries(
  manifest.packages.flatMap((p) => p.files.map((f) => [`dist/release/${f.file}`, f.file])),
);
function bundle() {
  writeFiles('.', { ...assets, 'dist/release/manifest.json': JSON.stringify(manifest) });
}

// The only programs on PATH are copies of Node. Its first argument selects the fixture script.
// In particular, neither a broken test nor a changed argument can select an installed publisher.
const command = `
const fs = require('node:fs');
const cmd = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
const has = s => args.includes(s);
const output = obj => console.log(JSON.stringify(obj));
const read = f => JSON.parse(fs.readFileSync(f));
fs.appendFileSync('calls', [cmd,...args].join(' ')+'\\n');
if (fs.existsSync('fail') && args.some(arg=>[read('fail')].flat().includes(require('node:path').basename(arg)))) {
  if (cmd==='stage') console.error('E403: trusted publisher not configured');
  process.exit(2);
}
if(cmd==='rev-parse') console.log(read('commit'));
if(cmd==='merge-base' && fs.existsSync('off-main')) process.exit(1);
if(cmd==='api') {
  if(has('DELETE')) {fs.writeFileSync('releases','[]');fs.rmSync('sealed',{recursive:true,force:true})}
  else if(args.some(arg=>arg.endsWith('/approvals'))) output(read('reviews'));
  else output([read('releases')]);
}
if(cmd==='release') {
  if(has('create')) {
    if (!has('--draft') || !has('--verify-tag')) process.exit(3);
    if(!has('--prerelease='+args[1].includes('-alpha.')))process.exit(3);
    fs.writeFileSync('notes', fs.readFileSync(0));
    fs.mkdirSync('sealed');
    for (const f of args.filter(f=>f.startsWith('dist/release/'))) fs.copyFileSync(f,'sealed/'+require('node:path').basename(f));
    fs.writeFileSync('releases',JSON.stringify([{...read('target'),draft:true}]));
  }
  if(has('edit') && !has('--draft=false'))process.exit(3);
  if(has('edit')) fs.writeFileSync('releases',JSON.stringify([read('target')]));
  if(has('download')) fs.cpSync('sealed',args[args.indexOf('--dir')+1],{recursive:true});
}
if(cmd==='stage') {
  if(args[0]!=='publish'||!has('--ignore-scripts')||!has('--provenance')||!has('latest')||!has('public')) process.exit(4);
  if (fs.existsSync('unreadable')) {
    console.log(fs.readFileSync('unreadable','utf8'));
    process.exit(0);
  }
  const name=args[1].endsWith('cli.tgz')?'evalmany':'@evalmany/core';
  output({[name]:{stageId:'receipt-'+fs.readFileSync(args[1],'utf8'),shasum:'display'}});
}`;
let bin;
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'release-tools-'));
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, join(bin, 'gh.exe'));
    for (const tool of ['git', 'npm']) linkSync(join(bin, 'gh.exe'), join(bin, `${tool}.exe`));
  } else for (const tool of ['gh', 'git', 'npm']) symlinkSync(process.execPath, join(bin, tool));
  return () => rmSync(bin, { recursive: true, force: true });
});
const cwd = scratchFolders();
beforeEach(() => {
  process.chdir(cwd('release-publish-'));
  vi.stubEnv('PATH', bin);
  writeFiles('.', {
    ...Object.fromEntries(
      ['api', 'release', 'rev-parse', 'merge-base', 'stage'].map((name) => [name, command]),
    ),
    'package.json': '{"type":"commonjs"}',
    'packages/core/package.json': JSON.stringify(npm[0]),
    'packages/cli/package.json': JSON.stringify(npm[1]),
    'python/cli/pyproject.toml': '[project]\nname = "evalmany"\nversion = "0.1.0a1"\n',
    'CHANGELOG.md': `## Unreleased\nLater\n\n## ${version} - 2026-12-28\n\nThese notes\n\n## 0.0.1\nOlder`,
    calls: '',
    summary: '',
    outputs: '',
  });
  write('commit', sha);
  write('releases', []);
  write('target', release);
  write('reviews', [
    { state: 'approved', user: { login: 'lzehrung' }, environments: [{ name: 'release' }] },
  ]);
});
afterEach(() => {
  process.chdir(root);
  vi.unstubAllEnvs();
});

it.each([
  [{ RELEASE_ENABLED: 'TRUE' }, 'off'],
  [{ RELEASE_ENABLED: '' }, 'off'],
  [{ GITHUB_EVENT_NAME: 'workflow_dispatch', RELEASE_ENABLED: 'false' }, 'dry'],
  [{ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }, 'dry'],
])('keeps %j away from the release environment', async (override, mode) => {
  await run('guard', { ...env, ...override });
  expect(read('outputs')).toContain(`mode=${mode}`);
  expect(read('summary')).toMatch(/disabled|rehears/i);
  expect(read('calls')).toBe('');
});
it.each([
  [{ GITHUB_REPOSITORY: 'other/fork' }, /repository/i],
  [{ GITHUB_REF: 'refs/heads/main' }, /tag/i],
  [{ GITHUB_REF: 'refs/tags/v00.1.0' }, /tag/i],
  [{ GITHUB_REF: 'refs/tags/v0.1.0-alpha.01' }, /tag/i],
  [{ GITHUB_REF: 'refs/tags/v0.1.0-beta.1' }, /tag/i],
  [{ GITHUB_REF: 'refs/tags/v0.1.1' }, /version/i],
  [{ GITHUB_SHA: 'c'.repeat(40) }, /commit/i],
])('refuses a bad release event %j', async (override, error) => {
  await expect(run('guard', { ...env, ...override })).rejects.toThrow(error);
  expect(read('outputs')).toBe('');
});
it('requires main ancestry, matching Python releases, and the version’s notes', async () => {
  write('off-main', true);
  await expect(run('guard', env)).rejects.toThrow(/merge-base|main/);
  rmSync('off-main');
  const pyfile = 'python/cli/pyproject.toml';
  const original = read(pyfile);
  writeFileSync(pyfile, original.replace('0.1.0a1', '0.1.0a2'));
  await expect(run('guard', env)).rejects.toThrow(/version/i);
  writeFileSync(pyfile, original);
  writeFileSync('CHANGELOG.md', '## Unreleased\n');
  await expect(run('guard', env)).rejects.toThrow(/CHANGELOG/);
});
it.each([
  [[]],
  [[{ state: 'rejected', user: { login: 'lzehrung' }, environments: [{ name: 'release' }] }]],
  [[{ state: 'approved', user: { login: 'other' }, environments: [{ name: 'release' }] }]],
  [[{ state: 'approved', user: { login: 'lzehrung' }, environments: [{ name: 'other' }] }]],
])('requires an owner review on release, not %j', async (reviews) => {
  bundle();
  write('reviews', reviews);
  await expect(run('release', env)).rejects.toThrow(/approval/i);
  expect(read('calls')).not.toContain('release create');
});
it('discards a leftover draft, attaches only tested bytes, then resumes without a build', async () => {
  write('releases', [{ ...release, draft: true }]);
  bundle();
  await run('guard', env);
  expect(read('outputs')).toContain('mode=new');
  await run('release', env);
  expect(read('calls')).toMatch(
    /DELETE[\s\S]*release create[\s\S]*release edit[\s\S]*release verify/,
  );
  expect(read('notes').trim()).toBe('These notes');
  expect(readdirSync('sealed').sort()).toEqual(readdirSync('dist/release').sort());
  expect(read('outputs')).toContain('created=1');
  rmSync('dist', { recursive: true });
  writeFileSync('calls', '');
  writeFileSync('outputs', '');
  await run('guard', env);
  expect(read('outputs')).toContain('mode=resume');
  await run('release', env);
  expect(read('calls')).not.toMatch(/DELETE|create|edit/);
  expect(read('outputs')).not.toContain('created=1');
}, 30000);
it('publishes a stable draft once and waits briefly for GitHub attestation', async () => {
  bundle();
  write('dist/release/manifest.json', { ...manifest, version: '0.1.0' });
  write('target', { ...release, tag_name: 'v0.1.0' });
  writeFileSync('CHANGELOG.md', '## 0.1.0\nStable');
  write('fail', 'verify');
  const time = clock(() => rmSync('fail'));
  await run('release', { ...env, GITHUB_REF: 'refs/tags/v0.1.0' }, undefined, time);
  expect(read('calls').match(/release create/g)).toHaveLength(1);
  expect(read('calls').match(/release verify /g)).toHaveLength(2);
  expect(time.now()).toBeLessThan(60000);
});
it.each(['create', 'edit', 'verify'])(
  'recovers a failed GitHub %s without replacing a published release',
  async (failed) => {
    bundle();
    write('fail', failed);
    await expect(run('release', env, undefined, clock())).rejects.toThrow(new RegExp(failed));
    rmSync('fail');
    writeFileSync('calls', '');
    await run('release', env);
    const calls = read('calls');
    expect(calls).toContain('release verify');
    if (failed === 'verify') expect(calls).not.toMatch(/DELETE|create|edit/);
    else expect(calls).toContain('release create');
  },
  30000,
);
it('rejects a mutable release or failed verification without revising a public release', async () => {
  write('releases', [{ ...release, immutable: false }]);
  await expect(run('release', env)).rejects.toThrow(/immutable/);
  write('releases', [release]);
  write('fail', 'verify');
  await expect(run('release', env, undefined, clock())).rejects.toThrow(/verify/);
  expect(read('calls')).not.toMatch(/DELETE|create|edit/);
});
it('stops before publication on corrupted or incomplete artifacts', async () => {
  bundle();
  writeFileSync('dist/release/cli.tgz', 'changed');
  await expect(run('release', env)).rejects.toThrow(/cli.tgz/);
  bundle();
  rmSync('dist/release/cli.tgz');
  await expect(run('release', env)).rejects.toThrow(/cli.tgz/);
  bundle();
  write('dist/release/manifest.json', { ...manifest, commit: 'd'.repeat(40) });
  await expect(run('release', env)).rejects.toThrow(/commit/);
  expect(read('calls')).not.toContain('release create');
});

async function registry(test) {
  const state = {
    visible: new Set(),
    missing: [],
    latest: version,
    workflow: 'release.yml',
    files: [],
    attempt: 0,
  };
  function npmRoute({ name, files: [{ file }] }, path, origin, json, res) {
    const data = {
      name: state.identity ?? name,
      version,
      dist: { tarball: `${origin}/${file}`, attestations: { url: `${origin}/proof` } },
    };
    if (path === `/${name}/${version}` && state.visible.has(name)) return json(data);
    if (path === `/${name}` && !state.missing.includes(name))
      return json({
        name,
        versions: state.visible.has(name) && !state.lag ? { [version]: data } : {},
        'dist-tags': { latest: state.latest },
      });
    if (path === `/${file}`) return res.end(state.bad || file);
    return null;
  }
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    const origin = `http://${req.headers.host}`;
    const json = (value) =>
      res.end(JSON.stringify(value, (key, field) => (key === state.omit ? undefined : field)));
    assert.equal(req.method, 'GET');
    if (state.interrupt?.(path, res)) return;
    if (npm.some((pkg) => npmRoute(pkg, path, origin, json, res))) return;
    if (path === '/proof') return json(npmProvenance(state.workflow, state.npmRepository));
    if (path === `/pypi/evalmany/${py.version}/json` && state.files.length)
      return json({
        info: { yanked: state.yank },
        urls: state.files.map((filename) => ({
          filename,
          url: `${origin}/${filename}`,
          yanked: state.yanked === filename,
        })),
      });
    if (path.startsWith('/integrity/')) return json(pyProvenance(state));
    if (state.files.includes(path.slice(1))) return res.end(state.badPy ?? path.slice(1));
    return res.writeHead(state.status ?? 404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  write('releases', [release]);
  writeFiles(
    '.',
    Object.fromEntries(
      Object.entries(assets).map(([path, bytes]) => [
        path.replace('dist/release', 'sealed'),
        bytes,
      ]),
    ),
  );
  write('sealed/manifest.json', manifest);
  try {
    await test(state, { npm: url, pypi: url });
  } finally {
    server.close();
  }
}
it('stages nothing if a name is missing; normal recovery never restages or runs a new build', async () => {
  await registry(async (s, bases) => {
    s.missing = ['evalmany', '@evalmany/core'];
    await expect(run('npm', { ...env, CREATED: '1' }, bases)).rejects.toThrow(
      /@evalmany\/core.*evalmany.*CONTRIBUTING/,
    );
    s.missing = [];
    // An earlier approval can still be scanning. A resume must reach the poll loop.
    s.status = 202;
    await run('npm', env, bases);
    writeFileSync('summary', '');
    await run('npm', { ...env, CREATED: '1', GITHUB_RUN_ATTEMPT: '2' }, bases);
    expect(read('summary')).toMatch(
      /no packages staged.*release already exists[\s\S]*Staged Packages[\s\S]*empty[\s\S]*gh workflow run release.yml --ref v0.1.0-alpha.1 -f restage=true/i,
    );
    expect(read('calls')).not.toContain('stage publish');
    expect(read('calls')).not.toContain('release create');
  });
});
it.each(['not JSON', '{}'])(
  'reports a submitted stage with receipt %s without encouraging resubmission',
  async (receipt) => {
    await registry(async (_s, bases) => {
      writeFileSync('unreadable', receipt);
      await run('npm', { ...env, CREATED: '1' }, bases);
      expect(read('summary')).toMatch(
        /evalmany.*submitted, receipt unreadable: check Staged Packages/,
      );
      expect(read('summary')).not.toContain('failed');
      expect(read('calls').match(/stage publish/g)).toHaveLength(2);
    });
  },
);
it('reports a stage failure, continues in order and restages only the missing version', async () => {
  await registry(async (s, bases) => {
    write('fail', 'core.tgz');
    await expect(run('npm', { ...env, CREATED: '1' }, bases)).rejects.toThrow(
      /@evalmany\/core.*fix.*trusted publisher.*approve.*Staged Packages on npmjs.com.*gh workflow run release.yml --ref v0.1.0-alpha.1 -f restage=true.*not public/i,
    );
    expect(read('summary')).toMatch(/@evalmany\/core.*failed[\s\S]*E403[\s\S]*receipt-cli.tgz/i);
    expect(read('calls')).toMatch(/stage publish .*core.tgz[\s\S]*stage publish .*cli.tgz/);
    rmSync('fail');
    s.visible.add('evalmany');
    writeFileSync('calls', '');
    await run('npm', { ...env, RESTAGE: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' }, bases);
    expect(
      read('calls')
        .split('\n')
        .filter((line) => line.startsWith('stage publish')),
    ).toEqual([expect.stringContaining('core.tgz')]);
  });
});
it('names every failed package when nothing stages', async () => {
  await registry(async (_s, bases) => {
    write('fail', ['core.tgz', 'cli.tgz']);
    await expect(run('npm', { ...env, CREATED: '1' }, bases)).rejects.toThrow(
      /@evalmany\/core, evalmany/,
    );
  });
});
it('uses the public versions, packuments and latest, even after a partial batch', async () => {
  await registry(async (s, bases) => {
    s.status = 202;
    s.latest = '0.1.0-alpha.0';
    const scans = [
      { status: 404 },
      { visible: new Set([npm[0].name]) },
      { visible: new Set(npm.map((p) => p.name)), lag: true },
      { lag: false },
      { latest: version },
    ];
    const time = clock(() => Object.assign(s, scans[s.attempt++]));
    await run('wait-npm', env, bases, time);
    expect(time.now()).toBe(5 * 60000);
    s.visible.delete('evalmany');
    const timeout = clock();
    await expect(run('wait-npm', env, bases, timeout)).rejects.toThrow(
      /evalmany.*gh workflow run.*--ref v0.1.0-alpha.1.*restage=true/,
    );
    expect(timeout.now()).toBe(3600000);
  });
});
it('stages an absent version when its packument has no versions map', async () => {
  await registry(async (s, bases) => {
    s.omit = 'versions';
    await run('npm', { ...env, CREATED: '1' }, bases);
    expect(read('summary')).toMatch(/receipt-core.tgz[\s\S]*receipt-cli.tgz/);
  });
});
it.each(['versions', 'dist-tags'])('waits for the packument’s missing %s', async (field) => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map(({ name }) => name));
    s.omit = field;
    const time = clock(() => {
      s.omit = undefined;
    });
    await run('wait-npm', env, bases, time);
    expect(time.now()).toBe(60000);
  });
});
it('retries a lost connection, rate limit and unavailable registry only during polling', async () => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map((p) => p.name));
    let status = 503;
    s.interrupt = (path, res) => {
      if (path !== '/core.tgz' || !status) return false;
      if (status === 'disconnect') res.destroy();
      else res.writeHead(status).end();
      return true;
    };
    const time = clock((elapsed) => {
      status = ['disconnect', 429, undefined][elapsed / 60000 - 1];
    });
    await expect(run('npm', { ...env, CREATED: '1' }, bases, time)).rejects.toThrow(/503/);
    expect(time.now()).toBe(0);
    expect(read('calls')).not.toContain('stage publish');
    await run('wait-npm', env, bases, time);
    expect(time.now()).toBe(180000);
  });
});
it('waits after a network timeout and reports the last transient read at expiry', async () => {
  await registry(async (s, bases) => {
    s.status = 503;
    const time = clock((elapsed) => {
      s.status = elapsed === 60000 ? 429 : 404;
    });
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')));
    try {
      await expect(run('wait-npm', env, bases, time)).rejects.toThrow(/429/);
      expect(time.now()).toBe(3600000);
    } finally {
      timeout.mockRestore();
    }
  });
});
it.each([
  [{ identity: 'wrong' }, /identity/],
  [{ bad: 'changed' }, /different bytes/],
  [{ workflow: 'wrong' }, /provenance/],
  [{ npmRepository: 'other/project' }, /Wrong provenance/],
])('does not poll through invalid npm state %j', async (change, error) => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map(({ name }) => name));
    Object.assign(s, change);
    const time = clock();
    await expect(run('wait-npm', env, bases, time)).rejects.toThrow(error);
    expect(time.now()).toBe(0);
  });
});
it('stops on changed public bytes or foreign provenance and never uploads PyPI early', async () => {
  await registry(async (s, bases) => {
    s.visible.add(npm[0].name);
    s.bad = 'changed';
    await expect(run('npm', { ...env, CREATED: '1' }, bases)).rejects.toThrow(/different bytes/);
    s.bad = '';
    s.workflow = 'other.yml';
    await expect(run('wait-npm', env, bases)).rejects.toThrow(/provenance/);
    expect(read('calls')).not.toContain('stage publish');
    s.workflow = 'release.yml';
    await expect(run('pypi', env, bases)).rejects.toThrow(/evalmany/);
    expect(existsSync('dist/pypi')).toBe(false);
  });
});
it('recovers a partial PyPI release from sealed files only, then checks both registries', async () => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map((p) => p.name));
    s.files = ['py.tar.gz'];
    await run('pypi', env, bases);
    expect(readdirSync('dist/pypi')).toEqual(['py.whl']);
    expect(read('dist/pypi/py.whl')).toBe('py.whl');
    expect(read('outputs')).toContain('upload=true');
    const timeout = clock();
    await expect(run('verify', env, bases, timeout)).rejects.toThrow(/py.whl/);
    expect(timeout.now()).toBe(900000);
    s.files.push('py.whl');
    await run('verify', env, bases);
    expect(read('summary')).toMatch(/verified/i);
    rmSync('dist/pypi', { recursive: true });
    writeFileSync('outputs', '');
    await run('pypi', env, bases);
    expect(read('outputs')).not.toContain('upload=true');
    s.visible.clear();
    await expect(run('verify', env, bases, clock())).rejects.toThrow(/core.tgz/);
  });
});
it('waits for an empty PyPI attestation list without treating the file as missing on resume', async () => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map((p) => p.name));
    s.files = ['py.whl', 'py.tar.gz'];
    s.pyAttestations = [];
    await expect(run('pypi', env, bases)).rejects.toThrow(/provenance/);
    expect(existsSync('dist/pypi')).toBe(false);
    const time = clock(() => {
      s.pyAttestations = [{ version: 1 }];
    });
    await run('verify', env, bases, time);
    expect(time.now()).toBe(60000);
  });
});
it('checks both registries until PyPI files and attestations are visible', async () => {
  await registry(async (s, bases) => {
    bundle();
    s.visible = new Set(npm.map((p) => p.name));
    const time = clock(() => {
      s.files = ['py.whl', 'py.tar.gz'];
    });
    s.interrupt = (path, res) => {
      if (time.now() === 60000 && path === '/py.whl') return res.writeHead(404).end();
      if (time.now() === 120000 && path.startsWith('/integrity/')) return res.writeHead(404).end();
      return false;
    };
    await run('verify', env, bases, time);
    expect(time.now()).toBe(180000);
    expect(read('summary')).toMatch(/verified/i);
  });
});
it.each([
  [{ files: [], status: 429 }, /429/],
  [{ yank: true }, /yanked/],
  [{ yanked: 'py.whl' }, /yanked/],
  [{ files: ['extra.whl'] }, /extra.whl/],
  [{ badPy: 'different' }, /different bytes/],
  [{ pyWorkflow: 'other.yml' }, /provenance/],
  [{ pyRepository: 'other/project' }, /Wrong provenance/],
])('refuses unsafe PyPI state %j before copying a file', async (change, error) => {
  await registry(async (s, bases) => {
    s.visible = new Set(npm.map((p) => p.name));
    s.files = ['py.whl'];
    Object.assign(s, change);
    await expect(run('pypi', env, bases)).rejects.toThrow(error);
    expect(existsSync('dist/pypi')).toBe(false);
    if (change.status) return;
    const time = clock();
    await expect(run('verify', env, bases, time)).rejects.toThrow(error);
    expect(time.now()).toBe(0);
  });
});

function npmProvenance(file, repo = repository) {
  const workflow = {
    repository: `https://github.com/${repo}`,
    path: `.github/workflows/${file}`,
  };
  const payload = Buffer.from(
    JSON.stringify({ predicate: { buildDefinition: { externalParameters: { workflow } } } }),
  ).toString('base64');
  return {
    attestations: [
      {
        predicateType: 'https://slsa.dev/provenance/v1',
        bundle: { dsseEnvelope: { payload } },
      },
    ],
  };
}

function pyProvenance(state) {
  return {
    attestation_bundles: [
      {
        publisher: {
          kind: 'GitHub',
          repository: state.pyRepository ?? repository,
          workflow: state.pyWorkflow ?? state.workflow,
        },
        attestations: state.pyAttestations ?? [{ version: 1 }],
      },
    ],
  };
}
