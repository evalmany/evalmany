// Installs the tarballs that `pnpm pack` makes into scratch projects, as an app would, and checks
// that an app can use them. scripts/verify-packages.mjs runs it.
//
// The flat npm install deliberately skips peer resolution: it is a layout for the declaration
// matrix, not a consumer compatibility check. The packages have no dependencies and their
// declarations import no peer, so it needs no registry. A second project links all packages except
// @trialkit/core, as pnpm does: core is a peer, so the app cannot import it, and TypeScript has to
// name each type that a package returns through that package (TS2883 and TS2742 when it cannot).
//
// In the flat project, `tsc` checks every entry and the types of `describeEval` and `studio` with
// each TypeScript version and module resolution below. Node.js loads the entries, starts the CLIs,
// generates and writes cases, and reads a template file and a prompt file (a copy of the `yaml`
// parser stands in for the one that an app installs). Separate npm
// and pnpm consumer projects then install packed adapters with strict peer resolution and run real
// node:test, Vitest and Jest evals. `pnpm deploy` supplies external runners' locked dependencies
// offline, in scratch node_modules that do not link back into the workspace.
// Packed-peer resolution may use the registry; each pnpm consumer starts with an empty metadata cache.
// Each child process has a time limit (`child-process.mjs`), and a `tsc` that fails without naming an
// error fails its cell. `test/install-test.test.mjs` feeds each rule a bad input.
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exec, execFile } from './child-process.mjs';

const requireHere = createRequire(import.meta.url);

// The CLI is the one package without the scope: `npm install trialkit` puts `trialkit` in
// node_modules, beside the folder @trialkit.
const CLI = 'trialkit';

// The lowest TypeScript that trialkit supports (`NoInfer` needs 5.4), and the one that this
// repository builds with. Both are devDependencies of the root package.
const COMPILERS = ['typescript-5.4', 'typescript'];

/**
 * The settings of an app: the `type` of its package.json, then `module` and `moduleResolution`.
 * TypeScript 7 removed `node10`. The bundler app has the default `lib`, with the DOM types that a
 * bundled app has; the others have the types of Node.js only, as the packages' own tsconfig has.
 */
const SETTINGS = [
  {
    id: 'node10',
    name: 'node10',
    type: 'commonjs',
    module: 'commonjs',
    moduleResolution: 'node10',
    compilers: ['typescript-5.4'],
  },
  {
    id: 'node16-cjs',
    name: 'node16, CommonJS app',
    type: 'commonjs',
    module: 'node16',
    moduleResolution: 'node16',
  },
  {
    id: 'nodenext-cjs',
    name: 'nodenext, CommonJS app',
    type: 'commonjs',
    module: 'nodenext',
    moduleResolution: 'nodenext',
  },
  {
    id: 'node16-esm',
    name: 'node16, ESM app',
    type: 'module',
    module: 'node16',
    moduleResolution: 'node16',
  },
  {
    id: 'bundler',
    name: 'bundler',
    type: 'module',
    module: 'esnext',
    moduleResolution: 'bundler',
    dom: true,
  },
];

// An app that does not list @trialkit/core cannot import it. It must still emit the declarations
// of what a scorer or a judge returns.
const STRICT = {
  id: 'strict',
  name: 'pnpm layout, core not listed',
  type: 'module',
  module: 'nodenext',
  moduleResolution: 'nodenext',
};

/** A test file in the test form, as the compiler sees it: `run` takes the task's input. */
const TYPED_SOURCE = `
describeEval('typed', { task: (country: string) => country.length }, (it) => {
  it('counts', async ({ run }) => {
    const length: number = await run('France');
    void length;
    // @ts-expect-error The task takes a string.
    void (() => run(5));
  });
});
`;

/** The Studio definition is inferred from the packed declarations, without generic arguments. */
const STUDIO_SOURCE = `
import { defineEval } from '@trialkit/core';
import { studio } from '@trialkit/studio';
import { studioDraft } from '@trialkit/studio/draft';

const draft = studioDraft<{ prompt: string }, string>(undefined);
if (draft) {
  const prompt: string = draft.config.prompt;
  const input: string | undefined = draft.cases?.[0]?.input;
  void [prompt, input, draft.options.reporters];
}

studio({
  eval: (config: { prompt: string }) => defineEval({
    name: 'packed studio',
    dataset: { cases: [{ id: 'a', input: config.prompt }] },
    task: (input) => input,
    scorers: [{ name: 'check', version: '1', score: () => ({ value: 1, pass: true }) }],
  }),
  config: {
    load: () => ({ prompt: 'saved' }),
    save: (next, { loaded }) => {
      const prompt: string = next.prompt;
      const saved: string = loaded.prompt;
      void [prompt, saved];
    },
  },
});

studio({
  test: { runner: 'node-test', file: './eval.test.mjs' },
  config: {
    load: () => ({ prompt: 'saved' }),
    save: (next) => { const prompt: string = next.prompt; void prompt; },
  },
});
`;

/** What a scorer or a judge returns, exported: its declaration has to name the type Scorer. */
const EMIT_SOURCE = `
import { classifierJudge, rubricJudge } from '@trialkit/judge';
import { anthropicModel } from '@trialkit/judge/anthropic';
import { openaiModel } from '@trialkit/judge/openai';
import { generateCases } from '@trialkit/judge/generate';
import { writeCases } from '@trialkit/cases/write';
import { readTraces, casesFromTraces, writeTraceEvidence } from '@trialkit/cases/traces';
import {
  editDistance,
  exact,
  includes,
  numeric,
  regex,
  type StandardSchemaV1,
  schema,
  setMatch,
} from '@trialkit/scorers';

// A hand-written double of the app's client: the file is compiled, never run.
const model = openaiModel({
  client: { chat: { completions: { create: async () => ({ model: 'double', choices: [] }) } } },
  model: 'double',
});
export const anthropic = anthropicModel({
  client: { messages: { create: async () => ({
    model: 'double', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
  }) } },
  model: 'double',
});
const aNumber: StandardSchemaV1 = {
  '~standard': {
    validate: (value) =>
      typeof value === 'number' ? { value } : { issues: [{ message: 'not a number' }] },
  },
};

export const exactScorer = exact();
export const includesScorer = includes();
export const numericScorer = numeric();
export const regexScorer = regex({ pattern: /a/ });
export const setMatchScorer = setMatch();
export const editDistanceScorer = editDistance();
export const schemaScorer = schema({ schema: aNumber });
export const rubric = rubricJudge({ model, rubric: 'The answer is polite.' });
export const classifier = classifierJudge({
  model,
  rubric: 'Say how polite the answer is.',
  choices: { polite: 1, rude: 0 },
});

// What case generation returns, exported: the declaration has to name EvalCase through the judge
// package, because the app cannot import core.
export const draftRows = async () =>
  (await generateCases({ model, source: { description: 'Short tickets.' }, count: 1 })).rows;
export const saveDraft = (rows: Awaited<ReturnType<typeof draftRows>>) =>
  writeCases('draft.jsonl', rows);
export const traceDraft = async () => casesFromTraces((await readTraces([])).traces, { redact: null });
export const saveEvidence = async () => writeTraceEvidence('evidence.jsonl', (await traceDraft()).evidence);
`;

/**
 * Installs the tarballs into scratch projects under `root`. The flat layout checks declarations
 * with each compiler and setting; isolated npm and pnpm consumers check strict peer resolution and
 * runner behavior. `needsPeer` names entries whose code imports an absent optional peer.
 * Returns the problems, and the lines of a table for the report.
 */
export function installTest(root, tarballs, needsPeer) {
  let compilers;
  try {
    compilers = findCompilers();
  } catch (error) {
    return { problems: [error.message], report: [] };
  }
  const flat = join(root, 'flat');
  try {
    installFlat(flat, tarballs);
  } catch (error) {
    return { problems: [`npm install of the tarballs failed:\n${output(error)}`], report: [] };
  }
  const manifests = readInstalledManifests(flat);
  const problems = packedManifestProblems(manifests);
  const entries = entriesOf(manifests, needsPeer);
  const esmOnly = entries.filter((entry) => entry.esmOnly).map((entry) => entry.specifier);
  const links = [];
  try {
    const rows = SETTINGS.map((setting) => {
      const dir = writeApp(flat, setting, entries);
      return {
        name: setting.name,
        cells: compilers.map((compiler) => cell(compiler, setting, dir, esmOnly, problems)),
      };
    });
    const strict = join(root, 'strict');
    writeStrictApp(strict, flat);
    linkStrict(strict, flat, manifests, links);
    rows.push({
      name: STRICT.name,
      cells: compilers.map((compiler) => cell(compiler, STRICT, strict, [], problems)),
    });
    const lines = [
      loadLine(flat, entries, problems),
      cliLine(flat, manifests, problems),
      studioBinLine(flat, manifests, problems),
      casegenLine(flat, problems),
      templateLine(flat, problems),
      promptLine(flat, problems),
      modelPeerLine(root, tarballs, manifests, problems),
      ...installConsumers(root, tarballs, manifests, problems),
    ];
    return { problems, report: [...table(rows, compilers), ...lines] };
  } finally {
    for (const link of links) unlinkSync(link);
  }
}

/** The compilers: devDependencies of the root package. */
export function findCompilers() {
  return COMPILERS.map((name) => {
    let manifest;
    try {
      manifest = requireHere.resolve(`${name}/package.json`);
    } catch {
      throw new Error(`${name} is not installed: run pnpm install`);
    }
    const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
    return { name, label: `TypeScript ${version}`, bin: join(dirname(manifest), 'bin', 'tsc') };
  });
}

/** Prove that an optional, installed Anthropic peer must satisfy the packed judge's range. */
export function checkModelPeers(root, judgeTarball, coreTarball) {
  const cases = [
    [undefined, true],
    ['0.91.1', true],
    ['0.137.0', true],
    ['1.0.0', true],
    ['0.91.0', false],
    ['2.0.0', false],
  ];
  for (const manager of ['npm', 'pnpm']) {
    for (const [version, accepted] of cases) {
      checkModelPeer(root, judgeTarball, coreTarball, manager, version, accepted);
    }
  }
}

function checkModelPeer(root, judgeTarball, coreTarball, manager, version, accepted) {
  const dir = join(root, 'model-peers', `${manager}-${version ?? 'absent'}`);
  const dependencies = {
    '@trialkit/core': `file:${relative(dir, coreTarball).replaceAll('\\', '/')}`,
    '@trialkit/judge': `file:${relative(dir, judgeTarball).replaceAll('\\', '/')}`,
  };
  if (version !== undefined) {
    const sdk = join(dir, 'sdk');
    writeFiles(sdk, {
      'package/package.json': { name: '@anthropic-ai/sdk', version },
    });
    execFile('tar', ['-czf', '../sdk.tgz', 'package'], {
      cwd: sdk,
      stdio: 'pipe',
      encoding: 'utf8',
    });
    dependencies['@anthropic-ai/sdk'] = 'file:./sdk.tgz';
  }
  writeFiles(dir, {
    'package.json': {
      name: `model-peer-${manager}`,
      version: '1.0.0',
      private: true,
      dependencies,
    },
  });
  const command =
    manager === 'npm'
      ? `npm install --prefix "${dir}" --offline --no-audit --no-fund --ignore-scripts --strict-peer-deps --package-lock=false`
      : 'pnpm install --offline --ignore-scripts --config.strict-peer-dependencies=true';
  let failure;
  try {
    exec(command, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  } catch (error) {
    failure = output(error);
  }
  const label = `${manager}, Anthropic ${version ?? 'absent'}`;
  if (accepted) {
    if (failure) throw new Error(`${label} should install:\n${failure}`);
    return;
  }
  if (!failure) throw new Error(`${label} should fail strict peer resolution`);
  if (!/ERESOLVE|ERR_PNPM_PEER_DEP_ISSUES/.test(failure)) {
    throw new Error(`${label} failed without a peer conflict:\n${failure}`);
  }
}

function modelPeerLine(root, tarballs, manifests, problems) {
  const packed = (name) => {
    const manifest = manifests.find((entry) => entry.name === name);
    return tarballs.find(
      (file) =>
        manifest &&
        basename(file) === `${name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`,
    );
  };
  try {
    const judge = packed('@trialkit/judge');
    const core = packed('@trialkit/core');
    if (!(judge && core)) throw new Error('the packed judge or core is missing');
    checkModelPeers(root, judge, core);
    return 'Anthropic optional peer: strict npm and pnpm ranges ✓';
  } catch (error) {
    problems.push(`Anthropic optional peer check failed:\n${output(error)}`);
    return 'Anthropic optional peer: strict npm and pnpm ranges ✗';
  }
}

/** Scratch consumers use a native runner or a real, locked fixture peer. */
const CONSUMERS = [
  { manager: 'npm', runner: 'node-test', adapter: '@trialkit/node-test' },
  { manager: 'pnpm', fixture: 'vitest-5', runner: 'vitest', adapter: '@trialkit/vitest' },
  { manager: 'pnpm', fixture: 'jest-30', runner: 'jest', adapter: '@trialkit/jest' },
];

function installConsumers(root, tarballs, manifests, problems) {
  const packed = new Map(
    manifests.map(({ name, version }) => [
      name,
      tarballs.find(
        (file) => basename(file) === `${name.replace('@', '').replace('/', '-')}-${version}.tgz`,
      ),
    ]),
  );
  return CONSUMERS.map(({ manager, fixture, runner, adapter }) => {
    const label = `${manager} ${runner} packed consumer`;
    const dir = join(root, 'consumer', `${manager}-${runner}`);
    try {
      prepareConsumer(dir, { manager, fixture, runner, adapter }, packed);
      noModelSdks(dir);
      for (const verdict of ['pass', 'fail']) runConsumer(dir, runner, verdict);
      runInitConsumer(dir, manager, runner);
      return `${label}: strict peers ✓, pass ✓, quality failure ✓, init ✓, no model SDKs ✓`;
    } catch (error) {
      problems.push(`${label} failed:\n${output(error)}`);
      return `${label}: ✗`;
    }
  });
}

/** Refuse any deployed link into the workspace before a package manager can change its target. */
export function assertSelfContained(dir) {
  const base = realpathSync(dir);
  const modules = join(dir, 'node_modules');
  const paths = [modules];
  for (const entry of readdirSync(modules, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) paths.push(join(entry.parentPath, entry.name));
  }
  for (const path of paths) {
    const fromConsumer = relative(base, realpathSync(path));
    if (fromConsumer === '..' || fromConsumer.startsWith(`..${sep}`) || isAbsolute(fromConsumer)) {
      throw new Error(`${path} in the deployed project links outside its scratch directory`);
    }
  }
}

/** A runner-only consumer must not acquire the judge's optional model SDK peers. */
export function noModelSdks(dir) {
  for (const name of ['ai', 'openai', '@anthropic-ai/sdk']) {
    if (existsSync(join(dir, 'node_modules', name))) {
      throw new Error(`${name} was installed in a runner-only consumer`);
    }
  }
  const store = join(dir, 'node_modules', '.pnpm');
  if (existsSync(store)) {
    const sdk = readdirSync(store).find((name) => /^(ai|openai|@anthropic-ai\+sdk)@/.test(name));
    if (sdk) throw new Error(`${sdk} was pulled into a runner-only consumer`);
  }
}

/** Run a real test through the installed runner and check both its verdict and the JSONL outcome. */
function runConsumer(dir, runner, verdict) {
  const vitest = runner === 'vitest';
  const native = runner === 'node-test';
  const jest = runner === 'jest';
  let imports = "const { describeEval } = require('@trialkit/jest');";
  if (vitest) {
    imports = "import { describeEval } from '@trialkit/vitest';\nimport { expect } from 'vitest';";
  }
  if (native) {
    imports =
      "import { describeEval } from '@trialkit/node-test';\nimport assert from 'node:assert/strict';";
  }
  const expected = verdict === 'pass' ? 'right' : 'wrong';
  const assertion = native
    ? `assert.equal(await run('right'), '${expected}');`
    : `expect(await run('right')).toBe('${expected}');`;
  const suite = `packed ${verdict}`;
  const source = [
    imports,
    `describeEval('${suite}', { task: async (value) => value }, (it) => {`,
    "  it('case', async ({ run }) => {",
    `    ${assertion}`,
    '  });',
    '});',
  ].join('\n');
  const file = join(dir, `${verdict}.eval.test.${jest ? 'cjs' : 'mjs'}`);
  const reporter = join(
    import.meta.dirname,
    '..',
    'fixtures',
    'contract',
    runner,
    jest ? 'reporter.cjs' : 'reporter.mjs',
  );
  const report = join(dir, 'runner-report.json');
  const results = join(dir, 'eval-results');
  rmSync(report, { force: true });
  rmSync(results, { recursive: true, force: true });
  writeFiles(dir, { [basename(file)]: source });
  if (vitest) {
    writeFiles(dir, {
      'vitest.config.mjs':
        "export default { test: { include: ['*.eval.test.mjs'], pool: 'forks' } };\n",
    });
  } else if (jest) {
    writeFiles(dir, {
      'jest.config.cjs': `module.exports = { rootDir: __dirname, testMatch: ['<rootDir>/*.eval.test.cjs'], watchman: false, verbose: false, reporters: [${JSON.stringify(reporter)}] };\n`,
    });
  }
  const args = consumerCommand(dir, runner, file, reporter);
  let exit = 0;
  let printed = '';
  try {
    printed = execFile(process.execPath, args, {
      cwd: dir,
      stdio: 'pipe',
      encoding: 'utf8',
      env: { ...process.env, TRIALKIT_CONTRACT_REPORT: report },
    });
  } catch (error) {
    exit = error.status;
    printed = output(error);
  }
  const wantExit = verdict === 'pass' ? 0 : 1;
  if (exit !== wantExit) {
    throw new Error(`${runner} ${verdict} eval exited ${exit}, expected ${wantExit}:\n${printed}`);
  }
  checkConsumerReport(report, runner, verdict, suite, printed);
  checkConsumerEvents(results, runner, verdict);
}

/** Initialize the already-installed consumer, then run and compare its generated fake-model eval. */
function runInitConsumer(dir, manager, runner) {
  const cli = join(dir, 'node_modules', CLI, 'dist', 'esm', 'bin.js');
  checkMissingCasesPeer(dir, cli);
  // The earlier contract-only configs select files at the project root, not generated evals.
  for (const file of ['vitest.config.mjs', 'jest.config.cjs'])
    rmSync(join(dir, file), { force: true });
  rmSync(join(dir, 'eval-results'), { recursive: true, force: true });
  execFile(
    process.execPath,
    [
      cli,
      'init',
      '--runner',
      runner,
      '--model',
      'fake',
      '--no-replay',
      '--yes',
      '--ci',
      'github',
      '--pm',
      manager,
    ],
    {
      cwd: dir,
      stdio: 'pipe',
      encoding: 'utf8',
    },
  );
  exec('npm run eval', { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  checkInitEvents(join(dir, 'eval-results'), runner);
  renameSync(join(dir, 'eval-results'), join(dir, 'init-base-results'));
  exec('npm run eval', { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  checkInitEvents(join(dir, 'eval-results'), runner);
  execFile(
    process.execPath,
    [cli, 'compare', 'init-base-results', 'eval-results', '--fail-on-regression'],
    {
      cwd: dir,
      stdio: 'pipe',
      encoding: 'utf8',
    },
  );
  runCommonjsInit(dir, cli, runner);
}

/** The optional cases peer must not be required by the rest of the packed CLI. */
function checkMissingCasesPeer(dir, cli) {
  if (existsSync(join(dir, 'node_modules', '@trialkit', 'cases'))) {
    throw new Error('runner-only consumer unexpectedly installed @trialkit/cases');
  }
  try {
    execFile(
      process.execPath,
      [cli, 'cases', 'from-traces', 'missing.jsonl', '--out', 'draft.jsonl', '--no-redact'],
      {
        cwd: dir,
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    throw new Error('cases from-traces accepted a missing @trialkit/cases peer');
  } catch (error) {
    if (error.status !== 2 || !output(error).includes('npm i @trialkit/cases')) throw error;
  }
}

/** Check CommonJS projects against the real packed runner, including Vitest's ESM choice. */
function runCommonjsInit(dir, cli, runner) {
  const manifestPath = join(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.type = 'commonjs';
  writeFiles(dir, { 'package.json': manifest });
  const extensions = runner === 'vitest' ? ['cjs', 'cts'] : ['ts', 'cts'];
  for (const extension of extensions) {
    rmSync(join(dir, 'evals'), { recursive: true, force: true });
    rmSync(join(dir, 'eval-results'), { recursive: true, force: true });
    const marker = `aaa.test.${extension}`;
    writeFiles(dir, { [marker]: '' });
    try {
      execFile(
        process.execPath,
        [cli, 'init', '--runner', runner, '--model', 'fake', '--yes', '--force', '--ci', 'none'],
        {
          cwd: dir,
          stdio: 'pipe',
          encoding: 'utf8',
        },
      );
      let expected = extension;
      if (runner === 'vitest') expected = extension === 'cts' ? 'ts' : 'mjs';
      if (runner === 'jest') expected = 'cjs';
      if (!existsSync(join(dir, 'evals', `example.eval.test.${expected}`)))
        throw new Error(`${runner} ${extension} project did not get a ${expected} eval`);
      exec('npm run eval', { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
      checkInitEvents(join(dir, 'eval-results'), runner);
    } finally {
      rmSync(join(dir, marker), { force: true });
    }
  }
}

/** A passing command is insufficient: the generated eval must complete all three trials. */
export function checkInitEvents(results, runner) {
  const files = existsSync(results)
    ? readdirSync(results).filter((file) => file.endsWith('.jsonl'))
    : [];
  if (files.length !== 1)
    throw new Error(`${runner} init wrote ${files.length} JSONL runs, expected one`);
  const events = readFileSync(join(results, files[0]), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const cases = events.filter((event) => event.type === 'CaseCompleted');
  const completed = events.filter((event) => event.type === 'RunCompleted');
  if (
    cases.length !== 1 ||
    cases[0].caseId !== 'double-charge' ||
    cases[0].outcome !== 'pass' ||
    cases[0].passes !== 3 ||
    cases[0].failures !== 0 ||
    cases[0].errors !== 0 ||
    completed.length !== 1 ||
    completed[0].summary.ok !== true
  ) {
    throw new Error(`${runner} init produced an incomplete or failing run`);
  }
}

function consumerCommand(dir, runner, file, reporter) {
  if (runner === 'node-test') {
    return ['--test', `--test-reporter=${pathToFileURL(reporter).href}`, file];
  }
  if (runner === 'vitest') {
    return [join(dir, 'node_modules/vitest/vitest.mjs'), 'run', file, `--reporter=${reporter}`];
  }
  return [
    join(dir, 'node_modules/jest/bin/jest.js'),
    '--runInBand',
    '--config',
    join(dir, 'jest.config.cjs'),
    '--runTestsByPath',
    file,
  ];
}

function prepareConsumer(dir, { manager, fixture, runner, adapter }, packed) {
  const coreTarball = packed.get('@trialkit/core');
  const adapterTarball = packed.get(adapter);
  const cliTarball = packed.get(CLI);
  if (!(coreTarball && adapterTarball && cliTarball))
    throw new Error('a packed adapter, core or CLI is missing');
  // Resolve packed peers with an empty metadata cache, as on a clean CI machine.
  const cache = join(dir, '..', `${runner}-metadata`);
  if (fixture) {
    deployConsumer(dir, fixture, adapter, runner, cache);
  } else {
    writeFiles(dir, { 'package.json': { private: true, type: 'module', devDependencies: {} } });
  }
  // Remove the deployed workspace copies so only a successful tarball install can run the evals.
  for (const name of ['@trialkit/core', adapter]) {
    rmSync(join(dir, 'node_modules', name), { recursive: true, force: true });
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  manifest.name = `consumer-${manager}-${runner}`;
  manifest.devDependencies['@trialkit/core'] =
    `file:${relative(dir, coreTarball).replaceAll('\\', '/')}`;
  manifest.devDependencies[adapter] = `file:${relative(dir, adapterTarball).replaceAll('\\', '/')}`;
  manifest.devDependencies[CLI] = `file:${relative(dir, cliTarball).replaceAll('\\', '/')}`;
  delete manifest.dependenciesMeta;
  writeFiles(dir, { 'package.json': manifest });
  const install =
    manager === 'npm'
      ? `npm install --prefix "${dir}" --offline --no-audit --no-fund --ignore-scripts --strict-peer-deps --package-lock=false`
      : `pnpm install --prefer-offline --trust-lockfile --ignore-scripts --no-frozen-lockfile --config.strict-peer-dependencies=true --config.cache-dir="${cache}"`;
  exec(install, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  for (const name of ['@trialkit/core', adapter]) {
    if (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
      throw new Error(`the packed ${name} was not installed`);
    }
  }
}

function deployConsumer(dir, fixture, adapter, runner, cache) {
  // The workspace install already checked this locked dependency closure's supply-chain policies.
  // Trust that lock here to avoid registry metadata requests; strict peer checks remain enabled.
  exec(
    `pnpm --filter fixture-${fixture} --offline --trust-lockfile --ignore-scripts --config.package-import-method=copy --config.strict-peer-dependencies=true --config.cache-dir="${cache}" deploy "${dir}"`,
    { cwd: join(import.meta.dirname, '..'), stdio: 'pipe', encoding: 'utf8' },
  );
  for (const name of ['@trialkit/core', adapter, runner]) {
    if (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
      throw new Error(`the deployed project has no ${name}`);
    }
  }
  assertSelfContained(dir);
}

export function checkConsumerReport(report, runner, verdict, suite, printed) {
  if (!existsSync(report)) {
    throw new Error(`${runner} ${verdict} eval wrote no runner report:\n${printed}`);
  }
  const runnerReport = JSON.parse(readFileSync(report, 'utf8'));
  const test = runnerReport.tests?.[0];
  if (
    runnerReport.tests?.length !== 1 ||
    Object.keys(runnerReport.errors ?? {}).length !== 0 ||
    test.name !== `${suite} > case` ||
    test.state !== (verdict === 'pass' ? 'passed' : 'failed') ||
    test.errors.length !== (verdict === 'pass' ? 0 : 1)
  ) {
    throw new Error(`${runner} ${verdict} eval reported ${JSON.stringify(runnerReport)}`);
  }
}

export function checkConsumerEvents(results, runner, verdict) {
  const files = existsSync(results) ? readdirSync(results) : [];
  if (files.length !== 1 || !files[0].endsWith('.jsonl')) {
    throw new Error(`${runner} ${verdict} eval wrote ${JSON.stringify(files)}, expected one run`);
  }
  const events = readFileSync(join(results, files[0]), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const cases = events.filter((event) => event.type === 'CaseCompleted');
  const completed = events.filter((event) => event.type === 'RunCompleted');
  if (
    events[0]?.type !== 'RunStarted' ||
    cases.length !== 1 ||
    cases[0].caseId !== 'case' ||
    cases[0].outcome !== verdict ||
    cases[0].passes !== (verdict === 'pass' ? 1 : 0) ||
    cases[0].failures !== (verdict === 'pass' ? 0 : 1) ||
    cases[0].errors !== 0 ||
    completed.length !== 1 ||
    events.at(-1) !== completed[0] ||
    completed[0].summary.ok !== (verdict === 'pass')
  ) {
    throw new Error(`${runner} ${verdict} eval emitted ${JSON.stringify(events)}`);
  }
}

/** `npm install` of the tarballs, then the types of Node.js that every app has. */
function installFlat(flat, tarballs) {
  writeFiles(flat, { 'package.json': { name: 'app', version: '0.0.0', private: true } });
  const files = tarballs.map((file) => `"${file}"`).join(' ');
  exec(
    `npm install --prefix "${flat}" --offline --no-audit --no-fund --ignore-scripts --legacy-peer-deps --package-lock=false ${files}`,
    { cwd: flat, stdio: 'pipe', encoding: 'utf8' },
  );
  // A copy, not a link: the scratch folder holds no link to a file outside it.
  const typesNode = dirname(requireHere.resolve('@types/node/package.json'));
  const undici = dirname(
    createRequire(join(typesNode, 'package.json')).resolve('undici-types/package.json'),
  );
  cpSync(typesNode, join(flat, 'node_modules', '@types', 'node'), { recursive: true });
  cpSync(undici, join(flat, 'node_modules', 'undici-types'), { recursive: true });
  // The parser that an app which reads YAML installs. `@trialkit/cases` loads it from its own place
  // in node_modules, so it has to be here.
  cpSync(dirname(requireHere.resolve('yaml/package.json')), join(flat, 'node_modules', 'yaml'), {
    recursive: true,
  });
}

/** The package.json of each installed package: what a user gets. */
function readInstalledManifests(flat) {
  const modules = join(flat, 'node_modules');
  const names = [
    ...readdirSync(join(modules, '@trialkit')).map((name) => `@trialkit/${name}`),
    CLI,
  ];
  return names
    .sort()
    .map((name) => JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')));
}

/** `pnpm pack` replaces `workspace:^` with a range: the caret range of core's version. */
export function packedManifestProblems(manifests) {
  const core = manifests.find((manifest) => manifest.name === '@trialkit/core');
  return manifests.flatMap((manifest) => {
    const range = manifest.peerDependencies?.['@trialkit/core'];
    if (JSON.stringify(manifest).includes('workspace:')) {
      return [`${manifest.name}: the packed package.json has a workspace: range`];
    }
    if (manifest !== core && range !== `^${core.version}`) {
      return [
        `${manifest.name}: the packed peer range of @trialkit/core is ${range}, expected ^${core.version}`,
      ];
    }
    if (manifest.name === '@trialkit/studio') {
      const cli = manifests.find((item) => item.name === CLI);
      if (manifest.peerDependencies?.[CLI] !== `^${cli.version}`) {
        return [`${manifest.name}: the packed peer range of ${CLI} must be ^${cli.version}`];
      }
    }
    return [];
  });
}

/** Each entry of each package: its specifier, whether it is ESM only, and whether it needs a peer. */
function entriesOf(manifests, needsPeer) {
  return manifests.flatMap((manifest) =>
    Object.entries(manifest.exports)
      .filter(([subpath]) => subpath !== './package.json')
      .map(([subpath, conditions]) => {
        const specifier = manifest.name + subpath.slice(1);
        return {
          specifier,
          esmOnly: !JSON.stringify(conditions).includes('"require"'),
          needsPeer: needsPeer.has(specifier),
        };
      }),
  );
}

/** The app of one setting: its package.json (the `type`), its tsconfig.json and its sources. */
function writeApp(flat, setting, entries) {
  const dir = join(flat, setting.id);
  const names = entries.map((_, index) => `entry${index}`);
  writeFiles(dir, {
    'package.json': { type: setting.type },
    'tsconfig.json': tsconfig(flat, setting, ['entries.ts', 'emit.ts']),
    'entries.ts': [
      "import { describeEval } from '@trialkit/node-test';",
      "import { describeEval as describeEvalVitest } from '@trialkit/vitest';",
      ...entries.map(({ specifier }, index) => `import * as ${names[index]} from '${specifier}';`),
      `void [${names.join(', ')}];`,
      TYPED_SOURCE,
      STUDIO_SOURCE,
      TYPED_SOURCE.replace('describeEval(', 'describeEvalVitest('),
    ].join('\n'),
    'emit.ts': EMIT_SOURCE,
  });
  return dir;
}

/** The app that cannot import core: it has only `emit.ts`, which imports no core. */
function writeStrictApp(strict, flat) {
  writeFiles(strict, {
    'package.json': { type: STRICT.type },
    'tsconfig.json': tsconfig(flat, STRICT, ['emit.ts']),
    'emit.ts': EMIT_SOURCE,
  });
}

function tsconfig(flat, { module, moduleResolution, dom }, files) {
  return {
    compilerOptions: {
      module,
      moduleResolution,
      target: 'es2022',
      ...(dom ? {} : { lib: ['es2022'] }),
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      // Checks the declarations of the packages too: an import that does not resolve in one of
      // them is an error here, where `skipLibCheck` would turn its types into `any`.
      skipLibCheck: false,
      types: ['node'],
      typeRoots: [join(flat, 'node_modules', '@types')],
      declaration: true,
      emitDeclarationOnly: true,
    },
    files,
  };
}

/**
 * Lays out the packages as pnpm does. The real folders are in a store inside node_modules (pnpm:
 * node_modules/.pnpm), with core beside each package, and the app's node_modules has a link to
 * each package except core. TypeScript then names core only as a path into the store: TS2883.
 * (The store is a copy of the folders that npm made, and every link leads into the scratch folder.)
 */
function linkStrict(strict, flat, manifests, links) {
  const store = join(strict, 'node_modules', '.store', 'node_modules');
  for (const { name } of manifests) {
    cpSync(join(flat, 'node_modules', name), join(store, name), { recursive: true });
  }
  for (const { name } of manifests.filter((manifest) => manifest.name !== '@trialkit/core')) {
    const link = join(strict, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    // A junction needs no privilege on Windows; the other systems make a symbolic link.
    symlinkSync(join(store, name), link, 'junction');
    links.push(link);
  }
}

/** A diagnostic or an output that is too long to show whole. */
const clip = (text) => (text.length > 200 ? `${text.slice(0, 197)}...` : text);

/**
 * One cell of the table: the app in `dir`, checked with `compiler`. `timeoutMs` is the time limit
 * of the compiler; a test gives a short one.
 */
export function cell(compiler, setting, dir, esmOnly, problems, timeoutMs) {
  if (setting.compilers && !setting.compilers.includes(compiler.name)) return '-';
  const { diagnostics, failure, crashed, text } = compile(compiler, dir, timeoutMs);
  // A compiler that ended as tsc does not end when it finds errors (a crash, an out-of-memory kill,
  // a signal, the time limit, an exit code other than 1 and 2) checked nothing, whatever it printed
  // before. A compiler that failed and named no error checked nothing either.
  if (crashed || (failure !== undefined && diagnostics.length === 0)) {
    const shown = clip(text.trim()) || '(no output)';
    const named =
      diagnostics.length === 0
        ? ' and named no error'
        : ', so the errors that it printed do not count';
    problems.push(`${compiler.label}, ${setting.name}: tsc ${failure}${named}:\n${shown}`);
    return '✗';
  }
  const expected = diagnostics.filter((diagnostic) => isEsmFromCommonJs(diagnostic, esmOnly));
  const unexpected = diagnostics.filter((diagnostic) => !expected.includes(diagnostic));
  if (unexpected.length > 0) {
    const shown = unexpected.slice(0, 8).map((d) => `    ${d.at ?? ''} ${d.code}: ${clip(d.text)}`);
    if (unexpected.length > shown.length) shown.push(`    ... ${unexpected.length - 8} more`);
    problems.push(`${compiler.label}, ${setting.name}:\n${shown.join('\n')}`);
    return '✗';
  }
  return expected.length > 0 ? `✓ (${expected.length} × TS1479)` : '✓';
}

/**
 * TypeScript reports TS1479 for an `import` of an ESM-only package from a CommonJS app, unless the
 * compiler can model `require` of ESM (TypeScript 5.8, with `module: nodenext`). The package
 * resolved, and the message tells the app to write `import()`. Any other error is a failure.
 */
function isEsmFromCommonJs(diagnostic, esmOnly) {
  return (
    diagnostic.code === 'TS1479' && esmOnly.some((specifier) => diagnostic.text.includes(specifier))
  );
}

/** The exit codes with which tsc ends when it finds errors: outputs skipped, outputs generated. */
const TSC_ERROR_EXITS = [1, 2];

/**
 * Runs `tsc` on the app in `dir`. It returns the diagnostics (the `error TSnnnn` lines), how the
 * compiler failed (`undefined` when it exited with 0), whether it `crashed` (it ended in another
 * way than with the exit code 1 or 2 that tsc has for errors: a crash, a kill, a signal, the time
 * limit), and what it printed. A compiler can fail with no diagnostic at all, and it can print
 * diagnostics and then crash: neither has checked the app.
 */
export function compile(compiler, dir, timeoutMs) {
  const args = [compiler.bin, '-p', join(dir, 'tsconfig.json'), '--pretty', 'false'];
  args.push('--outDir', join(dir, `out-${compiler.name}`));
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  let text = '';
  let failure;
  let crashed = false;
  try {
    execFile(process.execPath, args, { cwd: dir, encoding: 'utf8', stdio: 'pipe', ...limit });
  } catch (error) {
    text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    // No exit code (a number) means that a signal or the time limit ended the compiler.
    const exited = typeof error.status === 'number';
    failure = exited
      ? `exited with ${error.status}`
      : `was stopped (${error.code ?? error.signal})`;
    crashed = !(exited && TSC_ERROR_EXITS.includes(error.status));
  }
  const diagnostics = [];
  for (const line of text.split(/\r?\n/)) {
    // `file(line,column): error TS1234: text`; the lines that follow continue the text.
    const match = /^(?:(.+?\(\d+,\d+\)): )?error (TS\d+): (.*)$/.exec(line);
    if (match) diagnostics.push({ at: match[1], code: match[2], text: match[3] });
    else if (line.trim() !== '' && diagnostics.length > 0)
      diagnostics.at(-1).text += ` ${line.trim()}`;
  }
  return { diagnostics, failure, crashed, text };
}

/**
 * Node.js loads every entry with `import` and with `require`, except the entries that import a peer
 * which the scratch project does not have (vitest, jest, ai and so on). Returns the line for the
 * report.
 */
function loadLine(flat, entries, problems) {
  const names = entries.filter((entry) => !entry.needsPeer).map((entry) => entry.specifier);
  const results = [];
  for (const [kind, file, load] of [
    ['import', 'load.mjs', 'await import(name)'],
    ['require', 'load.cjs', 'require(name)'],
  ]) {
    const lines = [
      'const failed = {};',
      `for (const name of ${JSON.stringify(names)}) {`,
      `  try { ${load}; } catch (error) { failed[name] = String(error?.message ?? error); }`,
      '}',
      'console.log(JSON.stringify(failed));',
    ];
    writeFiles(flat, { [file]: `${lines.join('\n')}\n` });
    try {
      const stdout = execFile(process.execPath, [join(flat, file)], {
        cwd: flat,
        encoding: 'utf8',
        stdio: 'pipe',
      });
      const failed = Object.entries(JSON.parse(stdout.trim().split('\n').at(-1)));
      for (const [name, message] of failed) problems.push(`${kind} of ${name}: ${message}`);
      results.push(`${kind} ${failed.length === 0 ? '✓' : '✗'}`);
    } catch (error) {
      problems.push(`${kind} of the entries failed:\n${output(error)}`);
      results.push(`${kind} ✗`);
    }
  }
  const skipped = [...new Set(entries.filter((e) => e.needsPeer).map((e) => e.specifier))];
  return `Node.js loads ${names.length} entries: ${results.join(', ')} (not loaded, they need a peer: ${skipped.join(', ')})`;
}

/** The CLI starts from the installed package, and prints the version of its package.json. */
function cliLine(flat, manifests, problems) {
  const cli = manifests.find((manifest) => manifest.name === CLI);
  const bin = join(flat, 'node_modules', CLI, cli.bin.trialkit);
  try {
    const stdout = execFile(process.execPath, [bin, '--version'], {
      cwd: flat,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (stdout.trim() === cli.version) return `trialkit --version prints ${cli.version} ✓`;
    problems.push(`trialkit --version printed ${stdout.trim()}, not ${cli.version}`);
  } catch (error) {
    problems.push(`trialkit --version failed:\n${output(error)}`);
  }
  return 'trialkit --version ✗';
}

/**
 * The packed case generator and the packed writer work together offline, through `import` and
 * through `require`: a fake model, JSON Lines read back by core, and YAML that is written when a
 * parser can be found from the scratch folder, and else names the parser that is missing.
 */
function casegenLine(flat, problems) {
  copyFileSync(
    join(import.meta.dirname, '..', 'spec', 'fixtures', 'traces', 'otel.jsonl'),
    join(flat, 'trace.jsonl'),
  );
  const results = [];
  for (const kind of ['import', 'require']) {
    const load = (name) => (kind === 'import' ? `await import('${name}')` : `require('${name}')`);
    const source = `(async () => {
  const reply = { cases: [{ input: 'a', expected: null }, { input: 'b', expected: 'x' }] };
  const model = { id: 'fake:cases', generate: async () => ({ model: 'fake-1', text: JSON.stringify(reply) }) };
  const { generateCases } = ${load('@trialkit/judge/generate')};
  const { writeCases } = ${load('@trialkit/cases/write')};
  const { readTraces, casesFromTraces, writeTraceEvidence } = ${load('@trialkit/cases/traces')};
  const { readCases } = ${load('@trialkit/core/node')};
  const { rows, discarded } = await generateCases({ model, source: { description: 'Tickets.' }, count: 2 });
  await writeCases('draft-${kind}.jsonl', rows);
  const read = readCases('draft-${kind}.jsonl');
  const traces = await readTraces(['trace.jsonl']);
  const traceCases = await casesFromTraces(traces.traces, { redact: null, where: { error: true } });
  await writeTraceEvidence('trace-evidence-${kind}.jsonl', traceCases.evidence);
  const yaml = await writeCases('draft-${kind}.yaml', rows).then(() => 'written', (error) => error.message);
  console.log(JSON.stringify({ ids: read.map((row) => row.id), discarded, yaml, traceId: traceCases.cases[0]?.id, traceProblems: traces.problems.length }));
})();
`;
    const file = kind === 'import' ? 'casegen.mjs' : 'casegen.cjs';
    writeFiles(flat, { [file]: source });
    try {
      const stdout = execFile(process.execPath, [join(flat, file)], {
        cwd: flat,
        encoding: 'utf8',
        stdio: 'pipe',
      });
      const { ids, discarded, yaml, traceId, traceProblems } = JSON.parse(
        stdout.trim().split('\n').at(-1),
      );
      const ok =
        discarded === 0 &&
        ids.length === 2 &&
        /^trace-[0-9a-f]{64}$/.test(traceId) &&
        traceProblems === 0 &&
        ids.every((id) => /^generated-[0-9a-f]{64}$/.test(id)) &&
        (yaml === 'written' || yaml.includes('npm i yaml'));
      if (!ok) problems.push(`case generation through ${kind} gave ${stdout.trim()}`);
      results.push(`${kind} ${ok ? '✓' : '✗'}`);
    } catch (error) {
      problems.push(`case generation through ${kind} failed:\n${output(error)}`);
      results.push(`${kind} ✗`);
    }
  }
  return `generateCases and writeCases of the packed packages, offline: ${results.join(', ')}`;
}

/**
 * Copies two files of a corpus (a folder of `spec/fixtures`) into the scratch project, and returns
 * the `files` that the `expected.json` of the corpus pins.
 */
function copyCorpusFiles(flat, folder, names) {
  const corpus = join(import.meta.dirname, '..', 'spec', 'fixtures', folder);
  for (const name of names) copyFileSync(join(corpus, name), join(flat, name));
  return JSON.parse(readFileSync(join(corpus, 'expected.json'), 'utf8')).files;
}

/**
 * A packed reader of `@trialkit/judge/yaml` works through `import` and through `require`, with the
 * YAML parser of the project. `body` runs in a script that has loaded the subpath as `judgeYaml`,
 * and the last line that it prints must be `wanted` as JSON. `reader` names the check.
 */
function yamlReaderLine(flat, problems, reader, body, wanted) {
  const results = [];
  for (const kind of ['import', 'require']) {
    const load =
      kind === 'import'
        ? "await import('@trialkit/judge/yaml')"
        : "require('@trialkit/judge/yaml')";
    const source = `(async () => {\n  const judgeYaml = ${load};\n${body}\n})();\n`;
    const file = `${reader}.${kind === 'import' ? 'mjs' : 'cjs'}`;
    writeFiles(flat, { [file]: source });
    try {
      const stdout = execFile(process.execPath, [join(flat, file)], {
        cwd: flat,
        encoding: 'utf8',
        stdio: 'pipe',
      });
      const ok = stdout.trim().split('\n').at(-1) === JSON.stringify(wanted);
      if (!ok) problems.push(`${reader} through ${kind} gave ${stdout.trim()}`);
      results.push(`${kind} ${ok ? '✓' : '✗'}`);
    } catch (error) {
      problems.push(`${reader} through ${kind} failed:\n${output(error)}`);
      results.push(`${kind} ✗`);
    }
  }
  return `${reader} of the packed packages, with the YAML parser of the project: ${results.join(', ')}`;
}

/**
 * The packed template reader reads the template file of the corpus
 * (`spec/fixtures/read-template-files`), and refuses a file with a YAML problem, with its path and
 * line.
 */
function templateLine(flat, problems) {
  const valid = 'metric.yaml';
  const invalid = 'version-date.yaml';
  const files = copyCorpusFiles(flat, 'read-template-files', [valid, invalid]);
  const { id, evidence } = files[valid].template;
  const { line, reason } = files[invalid].error;
  const body = `  const { readTemplate } = judgeYaml;
  const template = readTemplate('${valid}');
  let refused;
  try { readTemplate('${invalid}'); } catch (error) { refused = error.message; }
  console.log(JSON.stringify({ id: template.id, evidence: template.evidence, refused }));`;
  const wanted = { id, evidence, refused: `${invalid}:${line}: ${reason}` };
  return yamlReaderLine(flat, problems, 'readTemplate', body, wanted);
}

/**
 * The packed prompt reader reads the prompt file of the corpus (`spec/fixtures/read-prompt-files`)
 * and gives the exact text that the corpus pins, and it refuses a file with a YAML problem, with
 * its path and line.
 */
function promptLine(flat, problems) {
  const valid = 'faithfulness.yaml';
  const invalid = 'duplicate-key.yaml';
  const files = copyCorpusFiles(flat, 'read-prompt-files', [valid, invalid]);
  const { system, user } = files[valid].prompt;
  const { line, reason } = files[invalid].error;
  const body = `  const { readPrompt } = judgeYaml;
  const prompt = readPrompt('${valid}');
  let refused;
  try { readPrompt('${invalid}'); } catch (error) { refused = error.message; }
  console.log(JSON.stringify({ prompt, refused }));`;
  const wanted = { prompt: { system, user }, refused: `${invalid}:${line}: ${reason}` };
  return yamlReaderLine(flat, problems, 'readPrompt', body, wanted);
}

/** The packed Studio bin starts and prints its usage. */
function studioBinLine(flat, manifests, problems) {
  const studio = manifests.find((manifest) => manifest.name === '@trialkit/studio');
  const bin = join(flat, 'node_modules', studio.name, studio.bin['trialkit-studio']);
  try {
    const stdout = execFile(process.execPath, [bin, '--help'], {
      cwd: flat,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (stdout.includes('trialkit-studio <file>')) return 'trialkit-studio --help ✓';
    problems.push(`trialkit-studio --help printed ${stdout.trim()}`);
  } catch (error) {
    problems.push(`trialkit-studio --help failed:\n${output(error)}`);
  }
  return 'trialkit-studio --help ✗';
}

/** The lines of the report: a column for each compiler. */
function table(rows, compilers) {
  const width = Math.max(...rows.map((row) => row.name.length));
  const line = (name, cells) =>
    [name.padEnd(width), ...cells.map((text) => text.padEnd(24))].join('  ').trimEnd();
  return [
    line(
      '',
      compilers.map((compiler) => compiler.label),
    ),
    ...rows.map((row) => line(row.name, row.cells)),
  ];
}

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
    writeFileSync(join(dir, name), text);
  }
}

/** What a failed child process printed. */
function output(error) {
  return `${error.stdout ?? ''}${error.stderr ?? ''}` || String(error.message);
}
