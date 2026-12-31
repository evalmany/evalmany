import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { exec, execFile } from './child-process.mjs';
import { publishedPackages } from './published-packages.mjs';
import { fingerprint, order, plan, verifyBundle } from './release-plan.mjs';
import { checkVersion, cleanHead, readPythonProjects } from './release-version.mjs';
import { verify, withVerificationScratch } from './verify-packages.mjs';

const text = (file) => readFileSync(file, 'utf8');
const output = 'dist/release';
const inherited = { stdio: 'inherit' };
async function step(label, run) {
  console.time(label);
  try {
    return await run();
  } finally {
    console.timeEnd(label);
  }
}

function packageRows(projects, registry, files) {
  const names = new Set(projects.map((p) => p.name));
  return projects.map(({ dir, name, version, requirements, peerDependencies }, index) => {
    const dependencies = requirements?.map((r) => r.name) ?? Object.keys(peerDependencies ?? {});
    return {
      registry,
      dir: dir.replaceAll('\\', '/'),
      name,
      version,
      cli: basename(dir) === 'cli',
      needs: dependencies.filter((n) => names.has(n)),
      files: files(index, name, version),
    };
  });
}

function smoke(cwd, cli, app, commit, tag) {
  const run = (...args) => execFile(cli[0], [...cli.slice(1), ...args], { cwd, encoding: 'utf8' });
  assert.equal(run('--version').trim(), app.version);
  const workflows = join(cwd, '.github/workflows');
  const [file] = readdirSync(workflows);
  assert(
    text(join(workflows, file)).includes(`/action@${commit} # ${tag}\n`),
    'Wrong action pin in installed init',
  );
  const events = text(join(cwd, 'control.jsonl'))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(events[0].library.version, app.version);
  assert.deepEqual(
    events.filter((e) => e.type === 'TrialCompleted').map((e) => [e.outcome, e.errorClass]),
    [
      ['fail', undefined],
      ['error', 'infrastructure'],
    ],
  );
  assert(run('report', 'control.jsonl', '--format', 'json').includes('release-control'));
}

function consumers(root, dir, { commit, packages }) {
  const npm = packages.find((p) => p.registry === 'npm' && p.cli);
  const core = packages.find((p) => p.dir === 'packages/core');
  const cwd = join(root, 'consumer/npm-node-test');
  const cli = join(cwd, 'node_modules', npm.name, 'dist/esm/bin.js');
  execFile(
    process.execPath,
    [cli, 'init', '--runner', 'node-test', '--model', 'fake', '--yes', '--force', '--pm', 'npm'],
    { cwd },
  );
  execFile(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {runEval,infrastructureError} from '${core.name}';
 import {jsonlFile} from '${core.name}/node';
 await runEval({name:'release-control',dataset:{cases:[{id:'wrong',input:0},{id:'down',input:1}]},
 task:x=>{if(x)throw infrastructureError('offline');return 'wrong'},
 scorers:[{name:'exact',version:'1',score:()=>({pass:false,value:0})}]},
 {reporters:[jsonlFile({path:'control.jsonl'})]});`,
    ],
    { cwd },
  );
  const tag = `v${npm.version}`;
  smoke(cwd, [process.execPath, cli], npm, commit, tag);
  const py = packages.find((p) => p.registry === 'pypi' && p.cli);
  const app = join(root, 'python');
  mkdirSync(app);
  const uv = (...args) => execFile('uv', args, { cwd: app, encoding: 'utf8' });
  execFile('git', ['init', '-q'], { cwd: app });
  uv('venv', '--offline');
  uv('pip', 'install', '--offline', '--no-index', '--find-links', dir, `${py.name}==${py.version}`);
  uv('run', '--no-sync', py.name, 'init', '--yes', '--pm', 'uv');
  uv(
    'run',
    '--no-sync',
    'python',
    '-c',
    `import asyncio
from ${py.name}.core import Dataset, EvalCase, EvalDefinition, InfrastructureError, ScoreValue, jsonl_file, run_eval, scorer
@scorer(name='exact',version='1')
def exact(case,output,ctx): return ScoreValue(0,False)
def task(x):
    if x: raise InfrastructureError('offline')
    return 'wrong'
definition=EvalDefinition(name='release-control',dataset=Dataset(cases=[EvalCase('wrong',0),EvalCase('down',1)]),task=task,scorers=[exact])
for path in ['base.jsonl','control.jsonl']:
    asyncio.run(run_eval(definition,reporters=[jsonl_file(path=path)]))`,
  );
  smoke(app, ['uv', 'run', '--no-sync', py.name], py, commit, tag);
  assert(
    uv(
      'run',
      '--no-sync',
      py.name,
      'compare',
      'base.jsonl',
      'control.jsonl',
      '--format',
      'json',
    ).includes('release-control'),
  );
}

/** Scratch can be on another drive. Stage and verify on the destination volume before swapping. */
export function replaceBundle(source, destination, manifest) {
  mkdirSync(dirname(destination), { recursive: true });
  const stage = mkdtempSync(`${destination}-`);
  const next = join(stage, 'next');
  const old = join(stage, 'old');
  let swapped = false;
  try {
    cpSync(source, next, { recursive: true });
    verifyBundle(next, manifest);
    if (existsSync(destination)) renameSync(destination, old);
    try {
      renameSync(next, destination);
      swapped = true;
    } catch (error) {
      if (existsSync(old)) renameSync(old, destination);
      throw error;
    }
  } finally {
    // Never delete the backup if restoring it failed.
    if (swapped || !existsSync(old)) rmSync(stage, { recursive: true, maxRetries: 3 });
  }
}

async function dry(root, commit, python, version, npm) {
  await step('Build npm', () => exec('pnpm build', inherited));
  const dir = join(root, 'tarballs');
  const archives = [];
  const verified = await step('Pack and verify npm', () =>
    verify(root, (file) => archives.push(fingerprint(dir, basename(file)))),
  );
  assert(verified, 'Package verification failed');
  const interpreter = execFile(
    'uv',
    ['run', '--no-sync', 'python', '-c', 'import sys; print(sys.executable)'],
    { encoding: 'utf8' },
  ).trim();
  await step('Build Python', () =>
    execFile(
      'uv',
      [
        'build',
        '--all-packages',
        '--no-build-isolation',
        // Without this, uv builds with its own backend, of its own version, not with the locked one.
        '--force-pep517',
        '--offline',
        '--python',
        interpreter,
        '--out-dir',
        dir,
      ],
      inherited,
    ),
  );
  rmSync(join(dir, '.gitignore'), { force: true });
  const packages = order([
    ...packageRows(npm, 'npm', (i) => [archives[i]]),
    ...packageRows(python, 'pypi', (_, name, v) =>
      ['.tar.gz', '-py3-none-any.whl'].map((suffix) =>
        fingerprint(dir, `${name.replaceAll('-', '_')}-${v}${suffix}`),
      ),
    ),
  ]);
  const manifest = { commit, version, packages };
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(dir, 'manifest.json'), json);
  await step('Inspect archives', () =>
    execFile(interpreter, ['scripts/release-artifacts.py', dir], {
      input: json,
      stdio: ['pipe', 'inherit', 'inherit'],
    }),
  );
  await step('Smoke installed CLIs', () => consumers(root, dir, manifest));
  verifyBundle(dir, manifest);
  assert.equal(cleanHead('.'), commit);
  const { submit } = plan(manifest, new Map());
  replaceBundle(dir, output, manifest);
  console.log(`Verified ${submit.length} artifacts in ${output} for ${commit}`);
}
if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('release:dry takes no arguments');
  const commit = cleanHead('.');
  const python = readPythonProjects();
  const version = checkVersion('.', python);
  const npm = publishedPackages().map(({ dir, pkg }) => ({ ...pkg, dir }));
  execFile('git', ['cat-file', '-e', `${commit}:action/action.yml`]);
  await withVerificationScratch((root) => dry(root, commit, python, version, npm));
}
