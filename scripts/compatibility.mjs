// Read-only locally: all dependency changes and tests run in a disposable clone of HEAD.
import { globSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, execFile } from './child-process.mjs';
import { sdkRows } from './replay-sdks.mjs';

const read = (path) => readFileSync(path, 'utf8');
const json = (path) => JSON.parse(read(path));
const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const major = (version) => Number(version.split('.')[0]);
const marker = '<!-- evalmany:weekly-compatibility -->';
const title = 'Dependency compatibility';

export function versions(data) {
  return Object.entries(data.versions ?? data.releases)
    .filter(
      ([version, files]) =>
        /^\d+\.\d+(?:\.\d+)?$/.test(version) &&
        (!Array.isArray(files) || files.some((f) => !f.yanked)),
    )
    .map(([version]) => version)
    .sort(compare);
}

export function newestAllowed(available, floor, upper) {
  return available.findLast((v) => compare(v, upper) < 0 && compare(v, floor) >= 0);
}

function pythonMetadata() {
  const script = `import json, pathlib, tomllib
print(json.dumps({p.parent.name: tomllib.loads(p.read_text('utf8')) for p in pathlib.Path('python').glob('*/pyproject.toml')}))`;
  const args = ['run', '--no-project', 'python', '-c', script];
  return JSON.parse(execFile('uv', args, { encoding: 'utf8', timeout: 30000 }));
}

export function inventory(metadata = pythonMetadata()) {
  const rows = new Map();
  function add(ecosystem, name, version, upper) {
    if (!version) throw Error(`No floor for ${name}`);
    const floor = version.split('.').length === 2 ? `${version}.0` : version;
    const key = `${ecosystem}:${name}:${floor}`;
    const limit = upper ?? `${major(version) + 1}.0.0`;
    if (!rows.has(key)) rows.set(key, { ecosystem, name, version: floor, upper: limit });
  }
  for (const file of globSync(['packages/*/package.json', 'package.json'])) {
    const pkg = json(file);
    if (!pkg.private || file === 'package.json') npmFloors(pkg, add);
  }
  pythonFloors(metadata, add);
  return [...rows.values()];
}

function npmFloors(pkg, add) {
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (name.startsWith('@evalmany/')) continue;
    for (const part of range.split(' || ')) add('npm', name, /^\^(\d+\.\d+\.\d+)$/.exec(part)?.[1]);
  }
  for (const value of Object.values(pkg.devDependencies ?? {})) {
    const alias = /^npm:(.+)@(\d+\.\d+\.\d+)$/.exec(value);
    if (alias) add('npm', alias[1], alias[2]);
  }
}

function pythonFloors(metadata, add) {
  for (const { project } of Object.values(metadata)) {
    for (const dep of [
      ...project.dependencies,
      ...Object.values(project['optional-dependencies'] ?? {}).flat(),
    ]) {
      if (dep.startsWith('evalmany')) continue;
      const [, name = dep, version, upper] = /^([\w.-]+)>=([\d.]+),<([\d.]+)$/.exec(dep) ?? [];
      add('PyPI', name, version, upper);
    }
  }
  const replay = metadata.replay;
  for (const { pins } of sdkRows(
    replay['dependency-groups'],
    replay.project['optional-dependencies'],
  )) {
    for (const sdk of pins) {
      const [name, version] = sdk.split('==');
      if (!name.startsWith('httpx')) add('PyPI', name, version);
    }
  }
  for (const [, name, version] of read('pyproject.toml').matchAll(
    /"(opentelemetry-[\w-]+)==([\d.]+)"/g,
  ))
    add('PyPI', name, version);
}

async function request(url, body) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) throw Error(`${url}: ${response.status}`);
  return response.json();
}

export async function audit(
  { ecosystem, name, version },
  available,
  query = (queries) => request('https://api.osv.dev/v1/querybatch', { queries }),
) {
  async function check(batch) {
    const { results } = await query(
      batch.map((v) => ({ package: { ecosystem, name }, version: v })),
    );
    if (!Array.isArray(results) || results.length !== batch.length)
      throw Error('Incomplete OSV response');
    return results.map((result) => {
      if (typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length === 0)
        return [];
      if (!Array.isArray(result.vulns) || result.vulns.some((v) => typeof v.id !== 'string'))
        throw Error('Invalid OSV response');
      return result.vulns.map((v) => v.id);
    });
  }
  const [ids] = await check([version]);
  if (!ids.length) return;
  const later = available.filter((v) => compare(v, version) > 0);
  let clean;
  for (let i = 0; i < later.length && !clean; i += 100) {
    const batch = later.slice(i, i + 100);
    clean = batch[(await check(batch)).findIndex((matches) => !matches.length)];
  }
  return `${ecosystem} ${name} ${version}: ${ids.join(', ').slice(0, 80)}; lowest clean: ${clean ?? 'none found'}`;
}

export async function probe(label, fn, test = false) {
  let incompatible = test;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fn();
    } catch (error) {
      console.error(label, error.message);
      incompatible &&= error.status > 0 && !error.signal && error.code !== 'ETIMEDOUT';
    }
  }
  return [incompatible ? 'incompatible' : 'could not check', label];
}

export function issueBody(rows) {
  if (!Array.isArray(rows) || rows.length > 100) throw Error('Invalid findings');
  const lines = rows.map((row) => {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !['could not check', 'incompatible', 'advisory', 'next major'].includes(row[0]) ||
      typeof row[1] !== 'string'
    )
      throw Error('Invalid finding');
    return `- **${row[0]}**: ${row[1].slice(0, 240).replace(/[^a-zA-Z0-9 ./,:;+-]/g, ' ')}`;
  });
  return [marker, 'See the compatibility workflow log for details.', ...lines].join('\n');
}

function issues(method, path = '', body) {
  const args = ['api', `repos/{owner}/{repo}/issues${path}`, '-X', method];
  if (body) args.push('--input', '-');
  else args.push('--paginate', '--slurp');
  const response = JSON.parse(
    execFile('gh', args, {
      input: JSON.stringify(body),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  return body ? response : response.flat().filter((issue) => !issue.pull_request);
}

export async function publish(rows, api = issues) {
  const body = issueBody(rows);
  const finding = rows.some(([kind]) => kind !== 'next major');
  const found = (await api('GET')).find(
    (issue) => issue.user.login === 'github-actions[bot]' && issue.body?.split('\n')[0] === marker,
  );
  if (!found) {
    if (finding) await api('POST', '', { title, body });
    return;
  }
  const path = `/${found.number}`;
  if (finding) await api('PATCH', path, { body });
  else {
    await api('POST', `${path}/comments`, { body: 'The compatibility check passed again.' });
    await api('PATCH', path, { state: 'closed' });
  }
}

function pinned(file, updates) {
  const pkg = json(file);
  Object.assign(pkg.devDependencies, updates);
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export function prepare(latest) {
  const workspace = 'pnpm-workspace.yaml';
  const changes = {
    [workspace]: read(workspace).replace(/^minimumReleaseAge: \d+/m, 'minimumReleaseAge: 0'),
  };
  const pin = (file, updates) => {
    changes[file] = pinned(file, updates);
  };
  const node = (name) => latest(`npm:${name}`);
  const py = (name) => latest(`PyPI:${name}`);
  for (const [fixture, target] of Object.entries({
    'vitest-4.1.12': 'vitest:4',
    'vitest-5': 'vitest:5',
    'jest-29': 'jest:29',
    'jest-30': 'jest:30',
  }))
    pin(`fixtures/${fixture}/package.json`, { [target.split(':')[0]]: node(target) });
  pin('packages/cases/package.json', { yaml: node('yaml:2'), 'smol-toml': node('smol-toml:1') });
  pin('packages/report-otel/package.json', {
    '@opentelemetry/api': node('@opentelemetry/api:1'),
    '@opentelemetry/sdk-trace-base': node('@opentelemetry/sdk-trace-base:2'),
  });
  pin('packages/judge/package.json', {
    ai: node('ai:7'),
    ai6: `npm:ai@${node('ai:6')}`,
    openai: node('openai:7'),
    openai6: `npm:openai@${node('openai:6')}`,
    '@anthropic-ai/sdk': node('@anthropic-ai/sdk:1'),
  });
  pin('packages/replay/package.json', { openai: node('openai:7') });
  const replay = 'python/replay/pyproject.toml';
  changes[replay] = read(replay).replace(/^replay-(?:httpx2-current|httpx) = .*$/gm, (line) =>
    line.replace(
      /(httpx2|openai|anthropic)==(\d+)\.[\d.]+/g,
      (_, name, m) => `${name}==${py(`${name}:${m}`)}`,
    ),
  );
  changes['pyproject.toml'] = read('pyproject.toml')
    .replace(/^(?:exclude-newer(?:-package)?|constraint-dependencies) = .*\n/gm, '')
    .replace(
      /"(opentelemetry-[\w-]+|ruamel\.yaml|pytest)(?:==|>=)(\d+)[^"]*"/g,
      (_, name, m) => `"${name}==${py(`${name}:${m}`)}"`,
    );
  return changes;
}

async function resolveVersions(rows, floors) {
  const releases = new Map();
  const selected = new Map();
  for (const item of floors) {
    const { name, ecosystem, version, upper } = item;
    const key = `${ecosystem}:${name}`;
    const registry = await probe(`${key} registry`, async () => {
      if (!releases.has(key)) {
        const url =
          ecosystem === 'npm'
            ? `https://registry.npmjs.org/${encodeURIComponent(name)}`
            : `https://pypi.org/pypi/${name}/json`;
        releases.set(key, versions(await request(url)));
      }
      const available = releases.get(key);
      const newest = newestAllowed(available, version, upper);
      if (!newest) throw Error(`No release for ${key}`);
      selected.set(`${key}:${major(version)}`, newest);
    });
    if (registry) rows.push(registry);
    const result = await probe(`${key} ${version} OSV`, async () => {
      const finding = await audit(item, releases.get(key) ?? []);
      if (finding) return ['advisory', finding];
    });
    if (result) rows.push(result);
  }
  const latest = (key) => {
    const value = selected.get(key);
    if (!value) throw Error(`Missing ${key}`);
    return value;
  };
  console.log(Object.fromEntries(selected));
  return { releases, latest };
}

const install = 'pnpm install --no-frozen-lockfile && pnpm build';
const sync = 'pnpm sync:python && pnpm sync:replay-sdks';
const suites = [
  [
    'Python packages',
    'uv run --offline --no-sync python -m pytest python/pytest python/report-otel python/cases python/replay',
    10,
  ],
  ['Python SDKs', 'pnpm test:replay-sdks', 5],
  ['Vitest and Jest', 'node scripts/contract.mjs vitest-4.1.12 vitest-5 jest-29 jest-30', 12],
  [
    'TypeScript packages',
    'pnpm exec vitest run packages/cases packages/judge packages/replay packages/report-otel',
    6,
  ],
];

function command(text, minutes) {
  console.log(text);
  exec(text, { stdio: 'inherit', timeout: minutes * 60000 });
}

async function scan(rows) {
  const baseline = await probe('baseline', () => {
    command(`pnpm install --frozen-lockfile && pnpm build && ${sync}`, 10);
    for (const [, text, minutes] of suites) command(text, minutes);
  });
  if (baseline) return rows.push(baseline);
  const floors = inventory();
  const { releases, latest } = await resolveVersions(rows, floors);
  for (const [file, contents] of Object.entries(prepare(latest))) writeFileSync(file, contents);
  const setup = await probe('installation and build', () =>
    command(
      `${install} && uv lock --upgrade-package httpx && uv sync --locked --all-packages --group replay-httpx2-current && pnpm sync:replay-sdks`,
      10,
    ),
  );
  if (setup) rows.push(setup);
  else
    for (const [label, text, minutes] of suites) {
      const failure = await probe(label, () => command(text, minutes), true);
      if (failure) rows.push(failure);
    }
  for (const runner of ['vitest', 'jest', 'pytest']) {
    const current = Math.max(
      ...floors.filter((item) => item.name === runner).map((item) => major(item.version)),
    );
    const next = releases
      .get(`${runner === 'pytest' ? 'PyPI' : 'npm'}:${runner}`)
      ?.findLast((v) => major(v) === current + 1);
    if (next) rows.push(await nextMajor(runner, current, next));
  }
}

async function nextMajor(runner, current, next) {
  const label = `${runner} ${next}`;
  const fixture = `${runner}-${current}`;
  const file = `fixtures/${fixture}/package.json`;
  const python = runner === 'pytest';
  const original = python ? null : read(file);
  if (!python) writeFileSync(file, pinned(file, { [runner]: next }));
  const uv = `uv run --no-sync --with pytest==${next} python`;
  const setup = python ? `${uv} -c "import pytest"` : install;
  const contract = python
    ? `${uv} -m pytest python/pytest`
    : `node scripts/contract.mjs ${fixture}`;
  const result =
    (await probe('install', () => command(setup, 8))) ??
    (await probe('contract', () => command(contract, 10), true));
  if (!python) writeFileSync(file, original);
  return ['next major', `${label}: ${result ? `${result[1]} failed` : 'passed'}`];
}

async function main() {
  const root = process.cwd();
  const rows = [];
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-compat-'));
  try {
    execFile('git', ['clone', '--quiet', '--no-hardlinks', root, dir], { timeout: 120000 });
    process.chdir(dir);
    await scan(rows);
  } catch (error) {
    console.error(error);
    rows.push(['could not check', 'setup or range selection']);
  } finally {
    process.chdir(root);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(rows.length ? issueBody(rows) : 'Compatibility checks passed.');
  if (process.argv[2] === '--report') writeFileSync('compatibility.json', JSON.stringify(rows));
  else if (rows.some(([kind]) => kind !== 'next major')) process.exitCode = 1;
}

if (import.meta.main) {
  if (process.argv[2] === '--publish') {
    let report;
    try {
      const path = 'findings/compatibility.json';
      if (statSync(path).size > 32000) throw Error('Oversize report');
      report = json(path);
      issueBody(report);
    } catch (error) {
      console.error(error);
      report = [['could not check', 'missing or invalid report']];
    }
    await publish(report);
  } else await main();
}
