import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function fingerprint(dir, file) {
  const bytes = readFileSync(join(dir, file));
  return { file, size: bytes.length, sha256: digest(bytes) };
}
export function verifyBundle(dir, expected) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (expected) assert.deepEqual(manifest, expected);
  const files = manifest.packages.flatMap((pkg) => pkg.files);
  assert.deepEqual(readdirSync(dir).sort(), ['manifest.json', ...files.map((f) => f.file)].sort());
  for (const entry of files)
    assert.deepEqual(fingerprint(dir, entry.file), entry, `${entry.file} changed`);
  return manifest;
}

export function order(packages) {
  const result = [];
  for (const registry of ['npm', 'pypi']) {
    const remaining = packages
      .filter((p) => p.registry === registry)
      .sort((a, b) => Number(!!a.cli) - Number(!!b.cli));
    const done = new Set();
    while (remaining.length) {
      const index = remaining.findIndex((p) => p.needs.every((name) => done.has(name)));
      if (index < 0)
        throw new Error(
          `Dependency cycle or missing package: ${remaining.map((p) => p.name).join(', ')}`,
        );
      const [pkg] = remaining.splice(index, 1);
      if (pkg.private || done.has(pkg.name))
        throw new Error(`Duplicate or private package: ${pkg.name}`);
      done.add(pkg.name);
      result.push(pkg);
    }
  }
  assert.equal(result.length, packages.length, 'Unknown registry');
  return result;
}

export function plan({ packages }, state) {
  assert.deepEqual(order(packages), packages, 'Invalid release order');
  const skip = [],
    submit = [];
  const pending = new Map(state);
  for (const pkg of packages)
    for (const { file, sha256 } of pkg.files) {
      if (!pending.has(file)) submit.push(file);
      else {
        assert.equal(pending.get(file), sha256, `${file} already exists with different bytes`);
        pending.delete(file);
        skip.push(file);
      }
    }
  if (pending.size)
    throw new Error(`Unexpected published files: ${[...pending.keys()].join(', ')}`);
  return { skip, submit };
}

async function get(url, missing = false) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (missing && response.status === 404) return null;
  if (response.status !== 200) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

function pypiFiles(data, name, version) {
  if (data.info?.yanked === true)
    throw new Error(`PyPI release ${name} ${version} is yanked; stop recovery`);
  const { urls } = data;
  assert(Array.isArray(urls) && urls.length, `Missing published files for ${name}`);
  for (const { filename, yanked } of urls) {
    if (yanked === true) throw new Error(`PyPI file ${filename} is yanked; stop recovery`);
  }
  return urls;
}

/** No default registry and no write operations. Only metadata 404 means absent. */
export async function registryState({ packages }, bases) {
  const state = new Map();
  for (const { registry, name, version, files } of packages) {
    const npm = registry === 'npm';
    const path = npm ? `${name.replace('/', '%2F')}/${version}` : `pypi/${name}/${version}/json`;
    const response = await get(new URL(path, bases[registry]), true);
    if (!response) continue;
    const data = await response.json();
    if (!npm && data.info?.yanked === true)
      throw new Error(`PyPI release ${name} ${version} is yanked; stop recovery`);
    const urls = npm ? [{ filename: files[0].file, url: data.dist.tarball }] : data.urls;
    assert(Array.isArray(urls) && urls.length, `Missing published files for ${name}`);
    for (const { filename, url, yanked } of urls) {
      if (!npm && yanked === true)
        throw new Error(`PyPI file ${filename} is yanked; stop recovery`);
      assert(
        files.some((f) => f.file === filename) && !state.has(filename),
        `Unexpected registry file ${filename}`,
      );
      const artifact = await get(url);
      state.set(filename, digest(new Uint8Array(await artifact.arrayBuffer())));
    }
  }
  return state;
}
