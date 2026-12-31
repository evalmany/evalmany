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
  for (const { file } of files)
    assert(/^[\w.-]+\.(tgz|whl|tar\.gz)$/.test(file), `Unexpected asset ${file}`);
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

export class Pending extends Error {}

async function get(url, hash = false) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    const { status } = response;
    if (status === 200)
      return hash ? digest(new Uint8Array(await response.arrayBuffer())) : await response.json();
    if (status === 404 && !hash) return null;
    const message = `${url}: HTTP ${status}`;
    if ([202, 404, 429].includes(status) || status >= 500) throw new Pending(message);
    throw new Error(message);
  } catch (error) {
    if (error instanceof TypeError || error.name === 'TimeoutError')
      throw new Pending(`${url}: ${error.message}`, { cause: error });
    throw error;
  }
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

export const repository = 'evalmany/evalmany';

function npmProof({ attestations }) {
  return attestations.some(({ predicateType, bundle }) => {
    if (predicateType !== 'https://slsa.dev/provenance/v1') return false;
    const { predicate } = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString());
    const { workflow } = predicate.buildDefinition.externalParameters;
    return (
      workflow.repository === `https://github.com/${repository}` &&
      workflow.path === '.github/workflows/release.yml'
    );
  });
}

async function pyProof(base, name, version, file) {
  const proof = await get(new URL(`integrity/${name}/${version}/${file}/provenance`, base));
  if (!proof?.attestation_bundles.some((bundle) => bundle.attestations.length))
    throw new Pending(`Missing provenance for ${file}`);
  assert(
    proof.attestation_bundles.some(
      ({ publisher, attestations }) =>
        publisher.kind === 'GitHub' &&
        publisher.repository === repository &&
        publisher.workflow === 'release.yml' &&
        attestations.length,
    ),
    `Wrong provenance for ${file}`,
  );
}

// During scanning, the version endpoint and the installer's package document can disagree.
// Either one rules out another submission. Both must agree before consumers can proceed.
async function npmFile({ name, version, files: [{ file, sha256 }] }, base, staging, unknown) {
  const path = name.replace('/', '%2F');
  const [pack, detail] = await Promise.all([
    get(new URL(path, base)),
    get(new URL(`${path}/${version}`, base)),
  ]);
  if (!pack) unknown.push(name);
  const listed = pack?.versions?.[version];
  const data = detail ?? listed;
  if (!data) return null;
  assert(data.name === name && data.version === version, `Wrong npm identity for ${name}`);
  if (detail && listed)
    assert.equal(detail.dist.tarball, listed.dist.tarball, `Conflicting URLs for ${name}`);
  const hash = await get(data.dist.tarball, true);
  assert.equal(hash, sha256, `${file} already exists with different bytes`);
  if (!staging) {
    if (!(listed && detail) || pack['dist-tags']?.latest !== version) return null;
    const url = data.dist.attestations?.url;
    const proof = url && (await get(url));
    if (!proof) return null;
    assert(npmProof(proof), `Wrong provenance for ${name}`);
  }
  return [file, hash];
}

export async function registryState({ packages }, bases, staging = false) {
  const state = new Map();
  const unknown = [];
  for (const pkg of packages) {
    const { registry, name, version, files } = pkg;
    if (registry === 'npm') {
      const result = await npmFile(pkg, bases.npm, staging, unknown);
      if (result) state.set(...result);
      continue;
    }
    const data = await get(new URL(`pypi/${name}/${version}/json`, bases.pypi));
    if (!data) continue;
    for (const { filename, url } of pypiFiles(data, name, version)) {
      const entry = files.find((f) => f.file === filename);
      assert(entry && !state.has(filename), `Unexpected registry file ${filename}`);
      const hash = await get(url, true);
      assert.equal(hash, entry.sha256, `${filename} already exists with different bytes`);
      state.set(filename, hash);
      await pyProof(bases.pypi, name, version, filename);
    }
  }
  if (staging && unknown.length)
    throw new Error(
      `Create npm names first: ${unknown.join(', ')}. https://github.com/${repository}/blob/main/CONTRIBUTING.md#release`,
    );
  return state;
}
