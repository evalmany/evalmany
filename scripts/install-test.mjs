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
// A separate scratch app follows the README's npm commands without using the locked consumers.
// Each child process has a time limit (`child-process.mjs`), and a `tsc` that fails without naming an
// error fails its cell. `test/install-test.test.mjs` feeds each rule a bad input.
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript-5.4';
import { parse } from 'yaml';
import { readLanding } from '../site/scripts/landing.mjs';
import { CHILD_TIMEOUT_MS, exec, execFile, formatChildFailure } from './child-process.mjs';
import { clip, compile, describeToolFailure, findCompilers } from './compilers.mjs';
import { codeBlocks } from './doc-code-blocks.mjs';
import { moduleName } from './module-references.mjs';

const requireHere = createRequire(import.meta.url);
// The strict install of a packed consumer starts from an empty metadata cache, as on a clean CI
// machine, so it fetches registry metadata for every package of the runner. The Jest consumer took
// longer than the general child limit of 300 s on a loaded Windows machine, while the whole
// verify-packages step takes about 200 s when the machine is idle.
const CONSUMER_INSTALL_TIMEOUT_MS = 900_000;

// The CLI is the one package without the scope: `npm install trialkit` puts `trialkit` in
// node_modules, beside the folder @trialkit.
const CLI = 'trialkit';
const ESM_ONLY_IMPORTS = new Set([CLI, '@trialkit/studio', '@trialkit/vitest']);
const PEER_FREE_ENTRIES = new Set(['@trialkit/judge/generate', '@trialkit/cases/write']);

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
import { classifierJudge, decisionJudge, rubricJudge } from '@trialkit/judge';
import { anthropicModel } from '@trialkit/judge/anthropic';
import { openaiDecisions, openaiModel } from '@trialkit/judge/openai';
import { typesafeDecisions } from '@trialkit/judge/typesafe';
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
export const typesafe = typesafeDecisions({ apiKey: 'fake', model: 'double' });
export const decisions = openaiDecisions({ apiKey: 'fake', model: 'double' });
export const decisionScorer = decisionJudge({
  client: typesafe,
  questions: [{ kind: 'yesNo', text: 'Is it useful?' }],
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
 * runner behavior. `entryPeers` lists the declared external peer references of each entry.
 * Returns the problems, and the lines of a table for the report.
 */
export function installTest(root, tarballs, entryPeers) {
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
    return {
      problems: [`npm install of the tarballs failed:\n${formatChildFailure(error)}`],
      report: [],
    };
  }
  const manifests = readInstalledManifests(flat);
  const problems = packedManifestProblems(manifests);
  const entries = entriesOf(manifests, entryPeers);
  const declaredPeers = manifests.flatMap((manifest) =>
    Object.keys(manifest.peerDependencies ?? {}),
  );
  let loads;
  try {
    loads = loadLine(flat, entries, problems, declaredPeers);
  } catch (error) {
    return { problems: [...problems, error.message], report: [] };
  }
  // YAML must be absent for the entry loads, but present for the app that exercises it.
  cpSync(dirname(requireHere.resolve('yaml/package.json')), join(flat, 'node_modules', 'yaml'), {
    recursive: true,
  });
  const links = [];
  try {
    const rows = SETTINGS.map((setting) => {
      const dir = writeApp(flat, setting, entries);
      return {
        name: setting.name,
        cells: compilers.map((compiler) => cell(compiler, setting, dir, problems)),
      };
    });
    const strict = join(root, 'strict');
    writeStrictApp(strict, flat);
    linkStrict(strict, flat, manifests, links);
    rows.push({
      name: STRICT.name,
      cells: compilers.map((compiler) => cell(compiler, STRICT, strict, problems)),
    });
    const lines = [
      loads,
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

export const MODEL_PEER_CASES = [
  [undefined, true],
  ['0.91.1', true],
  ['0.137.0', true],
  ['1.0.0', true],
  ['0.91.0', false],
  ['2.0.0', false],
];

/** Prove that an optional, installed Anthropic peer must satisfy the packed judge's range. */
function checkModelPeers(root, judgeTarball, coreTarball) {
  for (const manager of ['npm', 'pnpm']) {
    for (const [version, accepted] of MODEL_PEER_CASES) {
      checkModelPeer(root, judgeTarball, coreTarball, manager, version, accepted);
    }
  }
}

export function checkModelPeer(root, judgeTarball, coreTarball, manager, version, accepted) {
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
  // npm and pnpm read registry metadata for the peer they cannot resolve. A fresh cache per
  // check makes a local run need the same registry access as a clean CI runner.
  const cache = join(dir, '.cache');
  const command =
    manager === 'npm'
      ? `npm install --prefix "${dir}" --prefer-offline --cache "${cache}" --no-audit --no-fund --ignore-scripts --strict-peer-deps --package-lock=false`
      : `pnpm install --prefer-offline --config.cache-dir="${cache}" --ignore-scripts --config.strict-peer-dependencies=true`;
  let failure;
  try {
    exec(command, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  } catch (error) {
    failure = error;
  }
  const label = `${manager}, Anthropic ${version ?? 'absent'}`;
  if (accepted) {
    if (failure) throw new Error(`${label} should install:\n${formatChildFailure(failure)}`);
    return;
  }
  if (!failure) throw new Error(`${label} should fail strict peer resolution`);
  if (!anthropicPeerConflict(manager, failure)) {
    throw new Error(
      `${label} failed without a judge/Anthropic peer conflict:\n${formatChildFailure(failure)}`,
    );
  }
}

/** A partial log from a stopped command is not a peer-resolution verdict. */
export function anthropicPeerConflict(manager, error) {
  if (error.status !== 1 || error.signal || error.code === 'ETIMEDOUT') return false;
  const text = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  if (manager === 'npm') {
    const unresolved = /^npm (?:error|ERR!) Could not resolve dependency:\r?\n(.*)$/m.exec(
      text,
    )?.[1];
    return (
      /^npm (?:error|ERR!) code ERESOLVE\r?$/m.test(text) &&
      /^npm (?:error|ERR!) +peerOptional @anthropic-ai\/sdk@"[^"\r\n]+" from @trialkit\/judge@\S+/.test(
        unresolved ?? '',
      )
    );
  }
  if (!/^\[ERR_PNPM_PEER_DEP_ISSUES\]/m.test(text)) return false;
  // pnpm 12 groups peer failures by package. Match the requester within the SDK's block.
  const block = /^✕ unmet peer @anthropic-ai\/sdk\r?\n((?:[ \t]+[^\r\n]*\r?\n)*)/m.exec(
    `${text}\n`,
  )?.[1];
  return block !== undefined && /^[ \t]+@trialkit\/judge@\S+/m.test(block);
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
    problems.push(`Anthropic optional peer check failed:\n${formatChildFailure(error)}`);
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
  const consumers = CONSUMERS.map(({ manager, fixture, runner, adapter }) => {
    const label = `${manager} ${runner} packed consumer`;
    const dir = join(root, 'consumer', `${manager}-${runner}`);
    try {
      prepareConsumer(dir, { manager, fixture, runner, adapter }, packed);
      noModelSdks(dir);
      const runIds = runConsumer(dir, runner);
      if (runner === 'node-test') runNodeIdentityConsumer(dir);
      runInitConsumer(dir, manager, runner, runIds);
      return `${label}: strict peers ✓, pass ✓, quality failure ✓, init ✓, no model SDKs ✓`;
    } catch (error) {
      problems.push(`${label} failed:\n${formatChildFailure(error)}`);
      return `${label}: ✗`;
    }
  });
  consumers.push(vitestQuickstartLine(join(root, 'quickstart', 'app'), packed, problems));
  return consumers;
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

/** Run both verdict controls through the installed runner. */
export function runConsumer(dir, runner) {
  const runIds = new Set();
  for (const verdict of ['pass', 'fail']) {
    const id = runControl(dir, runner, verdict);
    requireNewRunId(runIds, id, `${runner} packed ${verdict}`);
  }
  return runIds;
}

function requireNewRunId(ids, id, context) {
  if (ids.has(id)) throw new Error(`${context} reused run ID ${id}`);
  ids.add(id);
}

/** Check one verdict both in the runner report and in the JSONL. */
function runControl(dir, runner, verdict) {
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
    printed = formatChildFailure(error);
  }
  const wantExit = verdict === 'pass' ? 0 : 1;
  if (exit !== wantExit) {
    throw new Error(`${runner} ${verdict} eval exited ${exit}, expected ${wantExit}:\n${printed}`);
  }
  checkConsumerReport(report, runner, verdict, suite, printed);
  return checkConsumerEvents(results, runner, verdict);
}

/** Mixed loaders must share a scope, while two native test files do not. */
export function runNodeIdentityConsumer(dir) {
  const scratch = join(dir, 'identity');
  const declare = (marker) => `describeEval('packed identity', {
    task: (value) => value, labels: { revision: '1' },
  }, (it) => it('case', () => console.log(${marker})));`;
  writeFiles(scratch, {
    'helper.cjs': `const { describeEval } = require('@trialkit/node-test');
      module.exports = (marker) => { ${declare('marker')} };`,
    'duplicate/suite.mjs': `import { describeEval } from '@trialkit/node-test';
      import add from '../helper.cjs';
      ${declare("'FIRST_BODY'")}
      add('DUPLICATE_BODY');`,
    'separate/first.mjs': "import add from '../helper.cjs'; add('FIRST_BODY');",
    'separate/second.mjs': "import add from '../helper.cjs'; add('SECOND_BODY');",
    'run.mjs': `import { run } from 'node:test';
      import { tap } from 'node:test/reporters';
      const results = run({ files: process.argv.slice(2), isolation: 'none' });
      results.on('test:fail', () => { process.exitCode = 1; });
      results.compose(tap).pipe(process.stdout);`,
  });
  const duplicate = join(scratch, 'duplicate');
  const run = (cwd, files) =>
    execFile(
      process.execPath,
      [join(scratch, 'run.mjs'), ...files.map((file) => join(cwd, file))],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    );
  for (const flags of [[], ['--test-name-pattern=case$']]) {
    try {
      const printed = execFile(
        process.execPath,
        ['--test', '--test-reporter=tap', ...flags, 'suite.mjs'],
        {
          cwd: duplicate,
          encoding: 'utf8',
          stdio: 'pipe',
        },
      );
      throw new Error(`mixed-loader duplicate passed:\n${printed}`);
    } catch (error) {
      const stdout = error.stdout ?? '';
      const stderr = error.stderr ?? '';
      const message = 'eval "packed identity" has two suites with the same labels';
      const rejected = stdout.includes(message) || stderr.includes(message);
      if (
        error.status !== 1 ||
        !/^not ok \d+ - .*suite\.mjs/m.test(stdout) ||
        !rejected ||
        stdout.includes('DUPLICATE_BODY') ||
        stderr.includes('DUPLICATE_BODY')
      ) {
        throw new Error(
          `mixed-loader duplicate did not fail the file:\n${formatChildFailure(error)}`,
        );
      }
    }
  }
  const separate = join(scratch, 'separate');
  run(separate, ['first.mjs', 'second.mjs']);
  checkDistinctNodeRuns(join(separate, 'eval-results'));
}

function checkDistinctNodeRuns(results) {
  const files = readdirSync(results);
  if (files.length !== 2)
    throw new Error(`expected two packed node:test runs, got ${files.join(', ')}`);
  const ids = new Set();
  for (const file of files) {
    const lines = readFileSync(join(results, file), 'utf8').trim().split('\n');
    const start = JSON.parse(lines[0]);
    const end = JSON.parse(lines.at(-1));
    if (
      start.type !== 'RunStarted' ||
      end.type !== 'RunCompleted' ||
      end.runId !== start.runId ||
      end.summary.cases.pass !== 1
    ) {
      throw new Error(`${file}: expected a completed packed node:test run with one pass`);
    }
    ids.add(start.runId);
  }
  if (ids.size !== 2) throw new Error('the two packed node:test runs have the same run ID');
}

function vitestQuickstartLine(dir, packed, problems) {
  const label = 'Vitest README quickstart';
  try {
    const quickstart = readVitestQuickstart();
    installVitestQuickstart(dir, quickstart.install, packed);
    runVitestQuickstart(dir, quickstart);
    return `${label}: install ✓, first eval ✓, first report ✓, CI selection ✓`;
  } catch (error) {
    problems.push(`${label} failed:\n${formatChildFailure(error)}`);
    return `${label}: ✗`;
  }
}

/** Read the checked-in procedure, not a separate copy of its eval or command arguments. */
function readVitestQuickstart() {
  const read = (doc) => readFileSync(join(import.meta.dirname, '..', doc), 'utf8');
  const readme = read('README.md');
  const guide = read('docs/guide.md');
  const source = codeBlocks(readme, ['ts'])[0]?.code;
  const file = /^\/\/ ((?:[\w-]+\/)*[\w.-]+\.test\.ts)\n/.exec(source ?? '')?.[1];
  if (!file || source !== codeBlocks(guide, ['ts'])[0]?.code)
    throw new Error('the README and guide must show the same Vitest starter and its test path');

  const commands = codeBlocks(readme, ['sh']).flatMap(({ code }) => code.split('\n'));
  const install = commands.find((line) => /^npm install .*\bTRIALKIT_DIST\b/.test(line));
  if (!install) throw new Error('the README must show how to install the packed Vitest packages');
  const { outputTitle: run } = readLanding(readme, (_file, url) => url);
  const guideRun = codeBlocks(guide, ['sh']).find(({ code }) => code.startsWith('npx vitest run '));
  if (run !== guideRun?.code)
    throw new Error('the README and guide must show the same Vitest run command');
  const reportPattern = /^npx trialkit report eval-results --out (eval-results\/[\w.-]+\.html)$/;
  const report = commands.find((line) => reportPattern.test(line));
  if (!report) throw new Error('the README must show how to report eval-results as HTML');
  return { file, source, install, run, report, reportPath: reportPattern.exec(report)[1] };
}

function runPublishedCommand(dir, command, overrides, timeout = CHILD_TIMEOUT_MS) {
  const settings = { NO_COLOR: '1', npm_config_prefix: dir, ...overrides };
  const envKey = (name) => name.toLowerCase().replaceAll('-', '_');
  const keys = new Set(Object.keys(settings).map(envKey));
  const inherited = Object.entries(process.env).filter(([name]) => !keys.has(envKey(name)));
  return execFile('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', command], {
    cwd: dir,
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...Object.fromEntries(inherited), ...settings },
    timeout,
  });
}

function installVitestQuickstart(dir, install, packed) {
  writeFiles(dir, {
    'package.json': { private: true, name: 'consumer-npm-vitest', type: 'module' },
  });
  // A space makes the published shell quotes necessary even on a host with a short temp path.
  const dist = join(dir, '.packed tarballs');
  mkdirSync(dist);
  const archives = new Map();
  for (const name of ['@trialkit/core', '@trialkit/vitest', CLI]) {
    const tarball = packed.get(name);
    if (!tarball) throw new Error(`the packed ${name} is missing`);
    const copied = join(dist, basename(tarball));
    copyFileSync(tarball, copied);
    archives.set(name, copied);
  }
  runPublishedCommand(
    dir,
    install,
    {
      TRIALKIT_DIST: dist.replaceAll('\\', '/'),
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_ignore_scripts: 'true',
      npm_config_legacy_peer_deps: 'false',
      npm_config_prefer_online: 'true',
      npm_config_strict_peer_deps: 'true',
    },
    CONSUMER_INSTALL_TIMEOUT_MS,
  );
  checkVitestInstall(dir, archives);
}

function checkVitestInstall(dir, archives) {
  const { devDependencies = {} } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  for (const [name, archive] of archives) {
    const specifier = devDependencies[name];
    if (!specifier?.startsWith('file:') || resolve(dir, specifier.slice(5)) !== archive)
      throw new Error(`the README's install did not add ${name} from ${basename(archive)}`);
  }
  for (const name of [...archives.keys(), 'vitest']) {
    if (!(devDependencies[name] && existsSync(join(dir, 'node_modules', name, 'package.json'))))
      throw new Error(`the README's install did not install ${name} in the app`);
  }
  for (const name of ['vitest', CLI]) {
    const bin = process.platform === 'win32' ? `${name}.cmd` : name;
    if (!existsSync(join(dir, 'node_modules', '.bin', bin)))
      throw new Error(`the README's install did not add the local ${name} executable`);
  }
}

function runVitestQuickstart(dir, quickstart) {
  const results = join(dir, 'eval-results');
  writeFiles(dir, { [quickstart.file]: `${quickstart.source}\n` });
  // npx must use the executables installed above, not fetch new ones.
  const local = { npm_config_offline: 'true', npm_config_yes: 'false' };
  const output = runPublishedCommand(dir, quickstart.run, local);
  checkInitTranscripts(results, 'vitest', ['classify']);
  if (![/\bclassify\b(?!\.)/, /\bdouble-charge\b/, /\b3\/3\b/].every((fact) => fact.test(output)))
    throw new Error(
      `the published Vitest command did not show classify, double-charge and 3/3:\n${output}`,
    );
  runPublishedCommand(dir, quickstart.report, local);
  if (!/\bclassify\b/.test(readFileSync(join(dir, quickstart.reportPath), 'utf8')))
    throw new Error('the first report must include classify');
  rmSync(results, { recursive: true });

  const cli = join(dir, 'node_modules', CLI, 'dist', 'esm', 'bin.js');
  initializeConsumer(dir, cli, 'vitest', 'npm');
  // Add a failing root test after init so it cannot determine the syntax of the example.
  writeFiles(dir, {
    'unrelated.test.mjs':
      "import { test } from 'vitest';\ntest('outside evals', () => { throw new Error('not an eval'); });\n",
  });
  const names = ['classify', 'example'];
  runPublishedCommand(dir, quickstart.run, local);
  checkInitTranscripts(results, 'vitest', names);
  rmSync(results, { recursive: true });
  runGeneratedReplay(dir, cli, 'vitest');
  checkInitTranscripts(results, 'vitest', names);
}

/** Keep the generated workflow inside the app, even under an enclosing checkout. */
export function initializeConsumer(dir, cli, runner, manager) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')),
  );
  execFile('git', ['init', '--quiet', '--template='], {
    cwd: dir,
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...env, GIT_CONFIG_GLOBAL: join(dir, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  });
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
}

/** Initialize the already-installed consumer, then run and compare its generated fake-model eval. */
function runInitConsumer(dir, manager, runner, runIds) {
  const cli = join(dir, 'node_modules', CLI, 'dist', 'esm', 'bin.js');
  checkMissingCasesPeer(dir, cli);
  // The earlier contract-only configs select files at the project root, not generated evals.
  for (const file of ['vitest.config.mjs', 'jest.config.cjs'])
    rmSync(join(dir, file), { force: true });
  rmSync(join(dir, 'eval-results'), { recursive: true, force: true });
  initializeConsumer(dir, cli, runner, manager);
  const app = { cwd: dir, stdio: 'pipe', encoding: 'utf8' };
  const results = join(dir, 'eval-results');
  exec(`${manager} run eval`, app);
  requireNewRunId(runIds, checkInitEvents(results, runner), `${runner} init base`);
  renameSync(results, join(dir, 'init-base-results'));
  if (manager === 'pnpm') runGeneratedReplay(dir, cli, runner);
  else exec(`${manager} run eval`, app);
  requireNewRunId(runIds, checkInitEvents(results, runner), `${runner} init replay`);
  execFile(
    process.execPath,
    [cli, 'compare', 'init-base-results', 'eval-results', '--fail-on-regression'],
    app,
  );
  runCommonjsInit(dir, cli, runner, manager, runIds);
}

/** Use the packed CLI's generated Bash step and verify its receipt and native runner report. */
export function runGeneratedReplay(dir, cli, runner) {
  const path = join(dir, '.github/workflows/trialkit.yml');
  const workflow = parse(readFileSync(path, 'utf8'));
  const step = workflow.jobs?.compare?.steps?.find((entry) => entry.id === 'head_replay');
  if (!step?.run) throw new Error(`${path} has no head_replay command`);
  const scratch = mkdtempSync(join(dir, 'replay-evidence-'));
  const receipt = join(scratch, 'output');
  const app = { cwd: dir, stdio: 'pipe', encoding: 'utf8' };
  let failure;
  try {
    execFile('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      ...app,
      cwd: resolve(dir, step['working-directory'] ?? '.'),
      env: {
        ...process.env,
        RUNNER_TEMP: scratch.replaceAll('\\', '/'),
        GITHUB_OUTPUT: receipt.replaceAll('\\', '/'),
      },
    });
  } catch (error) {
    if (typeof error.status !== 'number') throw error;
    failure = error;
  }
  try {
    const raw = existsSync(receipt) ? readFileSync(receipt, 'utf8') : '';
    const exit = /^exit_code=(\d+)\r?\n$/.exec(raw)?.[1];
    if (exit === undefined || Number(exit) !== (failure?.status ?? 0))
      throw new Error(`${runner} head replay did not write one matching exit_code`);
    execFile(
      process.execPath,
      [
        cli,
        '_check-replay',
        runner,
        exit,
        join(scratch, 'head-replay.json'),
        join(dir, 'eval-results'),
        'head',
        join(scratch, 'notes.md'),
      ],
      app,
    );
  } catch (error) {
    if (!failure) throw error;
    throw new Error(`${formatChildFailure(failure)}\n${formatChildFailure(error)}`, {
      cause: failure,
    });
  }
  if (failure) throw failure;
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
    if (error.status !== 2 || !error.stderr?.includes('npm i @trialkit/cases')) throw error;
  }
}

/** Check CommonJS projects against the real packed runner, including Vitest's ESM choice. */
function runCommonjsInit(dir, cli, runner, manager, runIds) {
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
        [
          cli,
          'init',
          '--runner',
          runner,
          '--model',
          'fake',
          '--yes',
          '--force',
          '--ci',
          'none',
          '--pm',
          manager,
        ],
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
      exec(`${manager} run eval`, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
      requireNewRunId(
        runIds,
        checkInitEvents(join(dir, 'eval-results'), runner),
        `${runner} ${extension} init`,
      );
    } finally {
      rmSync(join(dir, marker), { force: true });
    }
  }
}

/** A passing command is insufficient: the generated eval must complete all three trials. */
export function checkInitEvents(results, runner) {
  return checkInitTranscripts(results, runner, ['example'])[0];
}

function checkInitTranscripts(results, runner, names) {
  return checkTranscripts(results, runner, names, 'double-charge', 3, 'pass');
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
  exec(install, {
    cwd: dir,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: CONSUMER_INSTALL_TIMEOUT_MS,
  });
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
    // A copy-based deploy of the Jest fixture copies the runner's whole dependency tree, which is
    // as slow as the install on a loaded disk, so it has the same limit.
    {
      cwd: join(import.meta.dirname, '..'),
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: CONSUMER_INSTALL_TIMEOUT_MS,
    },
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
  return checkTranscripts(results, runner, [`packed ${verdict}`], 'case', 1, verdict)[0];
}

/** This verifier knows the whole scratch fixture, not the lifecycle of arbitrary evals. */
function checkTranscripts(results, runner, evalNames, caseId, trials, outcome) {
  // A generated node:test script also writes its TAP report there for the PR workflow.
  const all = existsSync(results) ? readdirSync(results) : [];
  const files = all.filter((file) => !(runner.startsWith('node-test') && file === 'node-test.tap'));
  if (files.length !== evalNames.length || files.some((file) => !file.endsWith('.jsonl'))) {
    const count = evalNames.length === 1 ? 'one run' : `${evalNames.length} runs`;
    throw new Error(
      `${runner} ${evalNames.join(', ')} wrote ${JSON.stringify(files)}, expected ${count}`,
    );
  }
  const remaining = new Set(evalNames);
  const pass = outcome === 'pass';
  const expected = [{ type: 'RunStarted' }, { type: 'CaseStarted', caseId }];
  for (let trial = 1; trial <= trials; trial++) {
    expected.push(
      { type: 'TrialStarted', caseId, trial },
      { type: 'TrialCompleted', caseId, trial, outcome },
    );
  }
  expected.push(
    {
      type: 'CaseCompleted',
      caseId,
      outcome,
      passes: pass ? trials : 0,
      failures: pass ? 0 : trials,
      errors: 0,
    },
    { type: 'RunCompleted' },
  );
  return files.map((file) => {
    const events = readFileSync(join(results, file), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const { runId, evalName } = events[0];
    const transcript = events.filter(({ type }) => type !== 'AttachmentAdded');
    const last = events.at(-1);
    if (
      !remaining.delete(evalName) ||
      typeof runId !== 'string' ||
      runId === '' ||
      events.some((event) => event.runId !== runId) ||
      events[0].type !== 'RunStarted' ||
      last.type !== 'RunCompleted' ||
      transcript.length !== expected.length ||
      expected.some((step, index) =>
        Object.entries(step).some(([field, value]) => transcript[index][field] !== value),
      ) ||
      last.summary?.ok !== pass ||
      !isDeepStrictEqual(last.summary.cases, {
        pass: Number(pass),
        fail: Number(!pass),
        error: 0,
        skip: 0,
        xfail: 0,
        xpass: 0,
      })
    ) {
      throw new Error(`${runner} ${evalName} emitted an unexpected transcript in ${file}`);
    }
    return runId;
  });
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

/** Each published entry and the declared external peers its files refer to. */
function entriesOf(manifests, entryPeers) {
  return manifests.flatMap((manifest) =>
    Object.keys(manifest.exports)
      .filter((subpath) => subpath !== './package.json')
      .map((subpath) => {
        const specifier = manifest.name + subpath.slice(1);
        return { specifier, peers: entryPeers.get(specifier) };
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

/**
 * One cell of the table: the app in `dir`, checked with `compiler`. `timeoutMs` is the time limit
 * of the compiler; a test gives a short one.
 */
export function cell(compiler, setting, dir, problems, timeoutMs) {
  if (setting.compilers && !setting.compilers.includes(compiler.name)) return '-';
  const { diagnostics, failure, crashed, text } = compile(compiler, dir, timeoutMs);
  const stopped = describeToolFailure({
    failure,
    crashed,
    found: diagnostics.length,
    text,
    label: `${compiler.label}, ${setting.name}: tsc`,
  });
  if (stopped !== undefined) {
    problems.push(stopped);
    return '✗';
  }
  const file = resolve(dir, 'entries.ts');
  const canWaive =
    setting.type === 'commonjs' &&
    ['node16', 'nodenext'].includes(setting.moduleResolution) &&
    diagnostics.some(({ code }) => code === 'TS1479') &&
    existsSync(file);
  const admits = canWaive ? esmImportLocations(dir, file) : () => false;
  const unexpected = diagnostics.filter((diagnostic) => !admits(diagnostic));
  if (unexpected.length > 0) {
    const shown = unexpected.slice(0, 8).map((d) => `    ${d.at ?? ''} ${d.code}: ${clip(d.text)}`);
    if (unexpected.length > shown.length) shown.push(`    ... ${unexpected.length - 8} more`);
    problems.push(`${compiler.label}, ${setting.name}:\n${shown.join('\n')}`);
    return '✗';
  }
  return diagnostics.length > 0 ? `✓ (${diagnostics.length} × TS1479)` : '✓';
}

/**
 * TypeScript reports TS1479 when a CommonJS app imports an ESM-only package, unless the compiler
 * can model `require` of ESM (TypeScript 5.8, with `module: nodenext`). Admit that diagnostic only
 * in the static import that provoked it. The manifest under test cannot grant an exception.
 */
function esmImportLocations(dir, file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const starts = source.getLineStarts();
  const spans = source.statements
    .filter(
      (node) =>
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        ESM_ONLY_IMPORTS.has(node.moduleSpecifier.text),
    )
    .map((node) => [node.getStart(source), node.end]);
  return ({ at, code }) => {
    if (code !== 'TS1479' || at === undefined) return false;
    const location = /^(.*)\((\d+),(\d+)\)$/.exec(at);
    if (!location || relative(file, resolve(dir, location[1])) !== '') return false;
    const line = Number(location[2]) - 1;
    const column = Number(location[3]) - 1;
    const offset = starts[line] + column;
    return (
      column >= 0 &&
      offset < (starts[line + 1] ?? source.end) &&
      spans.some(([start, end]) => start <= offset && offset < end)
    );
  };
}

/** Attempt both loads; only an expected missing external peer can explain a failed load. */
export function loadLine(flat, entries, problems, declaredPeers = []) {
  const peersByEntry = new Map(entries.map(({ specifier, peers }) => [specifier, peers]));
  const names = [...peersByEntry.keys()];
  const install = realpathSync.native(flat);
  const omitted = omittedPeers(install, peersByEntry, declaredPeers);
  checkAncestorPeers(install, omitted);
  const run = packedEntryProbe(install);
  const absent = new Set();
  const results = [];
  for (const kind of ['import', 'require']) {
    try {
      const failures = run(kind, names);
      const before = problems.length;
      for (const { name, missing, message } of failures) {
        const peer = missingEntryPeer(omitted, peersByEntry.get(name), missing);
        if (peer && !PEER_FREE_ENTRIES.has(name)) absent.add(`${name} → ${peer}`);
        else problems.push(`${kind} of ${name}: ${message}`);
      }
      results.push(`${kind} ${problems.length === before ? '✓' : '✗'}`);
    } catch (error) {
      problems.push(`${kind} of the entries failed:\n${formatChildFailure(error)}`);
      results.push(`${kind} ✗`);
    }
  }
  const blocked = absent.size ? ` (missing peers: ${[...absent].join(', ')})` : '';
  return `Node.js tries ${names.length} entries: ${results.join(', ')}${blocked}`;
}

function packedEntryProbe(flat) {
  const probe = join(flat, 'load-entries.mjs');
  copyFileSync(join(import.meta.dirname, 'load-entries.mjs'), probe);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^NODE_(?:PATH|OPTIONS)$/i.test(name)),
  );
  return (kind, names) => {
    const stdout = execFile(process.execPath, ['--no-global-search-paths', probe, kind, ...names], {
      cwd: flat,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  };
}

function omittedPeers(flat, peersByEntry, declaredPeers) {
  const peers = new Set(declaredPeers);
  for (const entryPeers of peersByEntry.values()) {
    for (const peer of entryPeers ?? []) peers.add(peer);
  }
  for (const peer of peers) {
    if (existsSync(join(flat, 'node_modules', peer))) peers.delete(peer);
  }
  return peers;
}

/** A parent package can satisfy a subpath even when it does not export the package root. */
function checkAncestorPeers(flat, omitted) {
  if (omitted.size === 0) return;
  const found = [];
  for (let dir = dirname(flat); ; dir = dirname(dir)) {
    for (const peer of omitted) {
      const path = join(dir, 'node_modules', peer);
      if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
        found.push(`${peer} found at ${realpathSync.native(path)}`);
      }
    }
    if (dirname(dir) === dir) break;
  }
  if (found.length > 0) {
    throw new Error(
      [
        'Packed entry load setup: expected these peers to be absent.',
        ...found,
        'Set VERIFY_SCRATCH_ROOT to an existing temporary directory without these peers above it.',
      ].join('\n'),
    );
  }
}

function missingEntryPeer(omitted, peers, missing) {
  const peer = missing === undefined ? undefined : moduleName(missing);
  return omitted.has(peer) && peers?.has(peer) ? peer : undefined;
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
    problems.push(`trialkit --version failed:\n${formatChildFailure(error)}`);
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
      problems.push(`case generation through ${kind} failed:\n${formatChildFailure(error)}`);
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
      problems.push(`${reader} through ${kind} failed:\n${formatChildFailure(error)}`);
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
    problems.push(`trialkit-studio --help failed:\n${formatChildFailure(error)}`);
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
