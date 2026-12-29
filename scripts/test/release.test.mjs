import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { replaceBundle } from '../release.mjs';
import { order, plan, registryState, verifyBundle } from '../release-plan.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

const scratch = scratchFolders();
const sha256 = createHash('sha256').update('packed').digest('hex');
const core = {
  registry: 'npm',
  name: '@demo/core',
  version: '1.0.0',
  needs: [],
  files: [{ file: 'core.tgz', sha256, size: 6 }],
};
const cli = {
  ...core,
  name: 'demo',
  needs: [core.name],
  files: [{ file: 'cli.tgz', sha256, size: 6 }],
};
const py = {
  ...core,
  registry: 'pypi',
  name: 'demo',
  files: ['demo.whl', 'demo.tar.gz'].map((file) => ({ file, sha256, size: 6 })),
};
const manifest = { packages: [core, cli, py] };

it('inspects actual archive contents, including private flags and the exact release SHA', () => {
  const dir = scratch('release-pin-');
  const commit = '1'.repeat(40);
  const check = (sha, hidden = false) => {
    writeFiles(dir, {
      'package/LICENSE': readFileSync('LICENSE', 'utf8'),
      'package/README.md': 'Example',
      'package/package.json': JSON.stringify({
        name: cli.name,
        version: cli.version,
        private: hidden,
        license: 'MIT',
      }),
      'package/dist/esm/index.d.ts': 'export {};',
      'package/dist/esm/commands/init/action-commit.js': `export const ACTION_COMMIT = '${sha}';`,
    });
    execFileSync('tar', ['-czf', 'cli.tgz', 'package'], { cwd: dir });
    execFileSync('uv', ['run', '--no-sync', 'python', 'scripts/release-artifacts.py', dir], {
      stdio: 'pipe',
      input: JSON.stringify({ commit, packages: [{ ...cli, cli: true, dir }] }),
    });
  };
  check(commit);
  expect(() => check('2'.repeat(40))).toThrow(/action pin/);
  expect(() => check(commit, true)).toThrow(/private/);
  writeFiles(dir, { 'UNICODE-LICENSE': 'required notice' });
  expect(() => check(commit)).toThrow(/cli\.tgz.*UNICODE-LICENSE/);
  unlinkSync(join(dir, 'UNICODE-LICENSE'));
  writeFiles(dir, { 'package/.env': 'secret' });
  expect(() => check(commit)).toThrow(/\.env/);
});

it.each([
  ['GNU_FORMAT', /demo\.tar\.gz: .* is not in the pax tar format/],
  // It gets past the format check, to the first file that an sdist may not hold.
  ['PAX_FORMAT', /unexpected file odd/],
])('checks the tar format of an sdist: %s', (format, message) => {
  const dir = scratch('release-tar-');
  writeFiles(dir, { odd: 'x' });
  const pack = `import sys, tarfile
with tarfile.open('demo.tar.gz', 'w:gz', format=tarfile.${format}) as archive:
    archive.add('odd', 'demo-1/odd')`;
  const python = ['run', '--no-sync', '--project', process.cwd(), 'python'];
  execFileSync('uv', [...python, '-c', pack], { cwd: dir });
  const packages = [{ ...py, dir, files: [{ file: 'demo.tar.gz' }] }];
  expect(() =>
    execFileSync('uv', [...python, 'scripts/release-artifacts.py', dir], {
      stdio: 'pipe',
      input: JSON.stringify({ commit: '1'.repeat(40), packages }),
    }),
  ).toThrow(message);
});

it('keeps the old bundle on failure and removes obsolete versions on success', () => {
  const root = scratch('release-swap-');
  const old = join(root, 'release');
  const next = join(root, 'scratch');
  const bundle = { packages: [core] };
  writeFiles(old, { 'old.tgz': 'previous', 'manifest.json': 'old manifest' });
  writeFiles(next, { 'core.tgz': 'broken', 'manifest.json': JSON.stringify(bundle) });
  expect(() => replaceBundle(next, old, bundle)).toThrow(/core.tgz/);
  expect(readFileSync(join(old, 'old.tgz'), 'utf8')).toBe('previous');
  expect(readFileSync(join(old, 'manifest.json'), 'utf8')).toBe('old manifest');
  writeFiles(next, { 'core.tgz': 'packed' });
  replaceBundle(next, old, bundle);
  expect(verifyBundle(old)).toEqual(bundle);
});

it('orders internal peers before consumers, rejecting reordered or private artifacts', () => {
  expect(order([cli, core])).toEqual([core, cli]);
  expect(() => plan({ packages: [cli, core] }, new Map())).toThrow(/order/);
  expect(() => order([{ ...core, private: true }])).toThrow(/private/);
  expect(() => order([{ ...core, needs: ['demo'] }, cli])).toThrow(/cycle/);
});

it.each(['changed', 'extra', 'missing'])('rejects a %s file before recovery', (kind) => {
  const dir = scratch('release-');
  writeFiles(dir, { 'core.tgz': 'packed', 'manifest.json': JSON.stringify({ packages: [core] }) });
  verifyBundle(dir);
  if (kind === 'missing') unlinkSync(join(dir, 'core.tgz'));
  else writeFileSync(join(dir, kind === 'extra' ? 'extra.tgz' : 'core.tgz'), 'pAcked');
  expect(() => verifyBundle(dir)).toThrow(/core.tgz|extra.tgz/);
});

it('reads only GETs, resumes one missing wheel, and stops on differing bytes or registry errors', async () => {
  let content = 'packed';
  let status = 404;
  const server = createServer((req, res) => {
    if (req.method !== 'GET') return res.writeHead(405).end();
    const origin = `http://${req.headers.host}`;
    const workflow = {
      repository: 'https://github.com/evalmany/evalmany',
      path: '.github/workflows/release.yml',
    };
    const payload = Buffer.from(
      JSON.stringify({ predicate: { buildDefinition: { externalParameters: { workflow } } } }),
    ).toString('base64');
    const data = {
      name: core.name,
      version: core.version,
      dist: { tarball: `${origin}/core.tgz`, attestations: { url: `${origin}/proof` } },
    };
    if (req.url === '/proof')
      return res.end(
        JSON.stringify({
          attestations: [
            {
              predicateType: 'https://slsa.dev/provenance/v1',
              bundle: { dsseEnvelope: { payload } },
            },
          ],
        }),
      );
    if (req.url === '/@demo%2Fcore')
      return res.end(
        JSON.stringify({ versions: { '1.0.0': data }, 'dist-tags': { latest: '1.0.0' } }),
      );
    if (req.url === '/@demo%2Fcore/1.0.0') return res.end(JSON.stringify(data));
    if (req.url.startsWith('/integrity/'))
      return res.end(
        JSON.stringify({
          attestation_bundles: [
            {
              publisher: {
                kind: 'GitHub',
                repository: 'evalmany/evalmany',
                workflow: 'release.yml',
              },
              attestations: [{ version: 1 }],
            },
          ],
        }),
      );
    if (req.url === '/pypi/demo/1.0.0/json')
      return res.end(
        JSON.stringify({ urls: [{ filename: 'demo.tar.gz', url: `${origin}/demo.tar.gz` }] }),
      );
    if (req.url === '/core.tgz' || req.url === '/demo.tar.gz') return res.end(content);
    res.writeHead(status).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const read = () => registryState(manifest, { npm: url, pypi: url });
    expect(plan(manifest, await read())).toEqual({
      skip: ['core.tgz', 'demo.tar.gz'],
      submit: ['cli.tgz', 'demo.whl'],
    });
    content = 'edited';
    expect(() => plan(manifest, new Map([['core.tgz', 'wrong']]))).toThrow(/core.tgz/);
    await expect(read()).rejects.toThrow(/core.tgz/);
    content = 'packed';
    status = 403;
    await expect(read()).rejects.toThrow(/403/);
  } finally {
    server.close();
  }
});

it.each([
  ['release', { yanked: true }, false, /demo 1\.0\.0.*yanked/],
  ['file', {}, true, /demo\.tar\.gz.*yanked/],
])('refuses a yanked PyPI %s even when the bytes match', async (_, info, yanked, message) => {
  const server = createServer((req, res) => {
    if (req.url === '/pypi/demo/1.0.0/json') {
      const url = `http://${req.headers.host}/demo.tar.gz`;
      return res.end(JSON.stringify({ info, urls: [{ filename: 'demo.tar.gz', url, yanked }] }));
    }
    res.end('packed');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const pypi = `http://127.0.0.1:${server.address().port}`;
    await expect(registryState({ packages: [py] }, { pypi })).rejects.toThrow(message);
  } finally {
    server.close();
  }
});
