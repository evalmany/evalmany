// Generates the init matrix from the built CLI. Run with --check to list stale files.
// Store each workflow once under workflows/<first case with those bytes>.yml.
// workflows.json gives each case its project destination and representative, or null.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { main } from '../packages/cli/dist/esm/cli.js';

const root = join(import.meta.dirname, '..');
const golden = join(root, 'packages/cli/test/init');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const check = process.argv.includes('--check');
if (process.argv.slice(2).some((arg) => arg !== '--check'))
  throw new Error('Usage: node scripts/generate-init.mjs [--check]');

function tree(dir) {
  const result = new Map();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    result.set(relative(dir, path).split(sep).join('/'), readFileSync(path));
  }
  return result;
}

const expected = new Map();
const cases = ['vitest', 'jest', 'node-test'].flatMap((runner) =>
  ['fake', 'openai', 'ai-sdk'].map((model) => ({ id: `${runner}-${model}`, runner, model })),
);
for (const runner of ['vitest', 'jest', 'node-test'])
  for (const pm of ['pnpm', 'yarn', 'bun'])
    cases.push({ id: `${runner}-fake-${pm}`, runner, model: 'fake', pm });
for (const extension of ['cjs', 'cts']) {
  cases.push({
    id: `vitest-fake-${extension}-project`,
    runner: 'vitest',
    model: 'fake',
    extension,
  });
}
for (const extension of ['ts', 'cts']) {
  cases.push({ id: `jest-fake-${extension}-project`, runner: 'jest', model: 'fake', extension });
}
for (const extension of ['ts', 'cts']) {
  cases.push({
    id: `node-test-fake-${extension}-project`,
    runner: 'node-test',
    model: 'fake',
    extension,
  });
}
const workflows = {};
const representatives = new Map();
cases.sort((a, b) => {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
});
for (const { id, runner, model, extension, pm = 'npm' } of cases) {
  workflows[id] = null;
  const argv = ['--yes', '--pm', pm, '--runner', runner, '--model', model];
  const input = extension
    ? '{\n  "name": "init-example",\n  "private": true,\n  "type": "commonjs"\n}\n'
    : '{\n  "name": "init-example",\n  "private": true\n}\n';
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-golden-')));
  try {
    writeFileSync(join(scratch, 'package.json'), input);
    if (extension) {
      writeFileSync(join(scratch, `existing.test.${extension}`), '');
      expected.set(`${id}/input/existing.test.${extension}`, '');
    }
    let stdout = '';
    let stderr = '';
    const code = await main(['init', '--dir', scratch, ...argv], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      actionCommit: SHA,
    });
    if (code !== 0) throw new Error(`${id}: init exited ${code}: ${stderr}`);
    expected.set(`${id}/input/package.json`, input);
    expected.set(`${id}/argv.json`, `[${argv.map((item) => JSON.stringify(item)).join(', ')}]\n`);
    expected.set(`${id}/stdout.txt`, stdout);
    for (const [path, bytes] of tree(scratch)) {
      if (!(path.startsWith('.github/workflows/') && path.endsWith('.yml'))) {
        expected.set(`${id}/expected/${path}`, bytes);
        continue;
      }
      const key = bytes.toString('base64');
      const representative = representatives.get(key) ?? id;
      if (representative === id) {
        representatives.set(key, id);
        expected.set(`workflows/${id}.yml`, bytes);
      }
      workflows[id] = { path, representative };
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
expected.set('workflows.json', `${JSON.stringify(workflows, null, 2)}\n`);

const actual = existsSync(golden) ? tree(golden) : new Map();
const stale = [...new Set([...expected.keys(), ...actual.keys()])]
  .filter((path) => {
    const content = expected.get(path);
    if (content === undefined) return true;
    return !actual.get(path)?.equals(typeof content === 'string' ? Buffer.from(content) : content);
  })
  .sort();
for (const path of stale) {
  console.log(path);
  if (check) continue;
  const destination = join(golden, path);
  const text = expected.get(path);
  if (text === undefined) rmSync(destination);
  else {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, text);
  }
}
if (check && stale.length) process.exitCode = 1;
else
  console.log(check ? 'Init goldens are current.' : `Updated ${stale.length} init golden files.`);
