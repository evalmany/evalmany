// Loads the built @trialkit/core, @trialkit/core/node, @trialkit/core/util and
// @trialkit/core/adapter through `import` and through `require`. With each, it runs an eval that
// writes JSON Lines with jsonlFile and reads the file back with readRuns, calls the util functions,
// runs the tests and the closing call of a suite from createSuite (the part of a runner adapter
// that does not depend on the runner), and runs an eval whose task never answers, which
// trialTimeoutMs must end in `error`. `pnpm smoke` runs this file in Node.js, and also in Bun and
// Deno when they are installed: each as a plain script, with no test runner that keeps the process
// alive.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireModule = createRequire(import.meta.url);
const loaders = {
  import: async () => ({
    ...(await import('@trialkit/core')),
    ...(await import('@trialkit/core/node')),
    ...(await import('@trialkit/core/util')),
    ...(await import('@trialkit/core/adapter')),
  }),
  require: () => ({
    ...requireModule('@trialkit/core'),
    ...requireModule('@trialkit/core/node'),
    ...requireModule('@trialkit/core/util'),
    ...requireModule('@trialkit/core/adapter'),
  }),
};
const runtime = globalThis.Deno ? 'deno' : globalThis.Bun ? 'bun' : 'node';
// A healthy run takes about a second. Bun 1.3 does not exit while a top-level await waits for a
// timer that does not keep the process alive: it hangs until this timeout.
const CHILD_TIMEOUT_MS = 30_000;

// When a trial timer does not keep the process alive, Node.js exits while an eval waits for it.
// This exit code makes that a failure, and the exit handler names the check that did not end.
let running;
process.exitCode = 1;
process.on('exit', () => {
  if (running) console.log(`✗ ${running}: the process exited before the check ended`);
});
for (const [how, load] of Object.entries(loaders)) {
  const trialkit = await load();
  running = `${runtime} ${how}`;
  await writesJsonLines(trialkit, running);
  await usesUtil(trialkit, running);
  await runsSuite(trialkit, running);
  await timesOutHungTask(trialkit, running);
  running = undefined;
  console.log(`✓ ${runtime}: @trialkit/core, /node, /util and /adapter through ${how}`);
}
process.exitCode = 0;

// From Node.js, run the same file in the other runtimes that are installed.
if (runtime === 'node') {
  const file = fileURLToPath(import.meta.url);
  for (const [command, args] of [
    ['bun', [file]],
    ['deno', ['run', '-A', file]],
  ]) {
    const { error, status } = spawnSync(command, args, {
      stdio: 'inherit',
      timeout: CHILD_TIMEOUT_MS,
    });
    if (error?.code === 'ENOENT') console.log(`- ${command}: not installed, skipped`);
    else if (error?.code === 'ETIMEDOUT') {
      console.log(`✗ ${command}: did not finish in ${CHILD_TIMEOUT_MS / 1000} s`);
    }
    if (error?.code !== 'ENOENT' && (error || status !== 0)) process.exitCode = 1;
  }
}

/**
 * A passing eval with a jsonlFile reporter: it writes one file, from RunStarted to RunCompleted.
 * readRuns reads the file back as one complete run.
 */
async function writesJsonLines({ runEval, rate, jsonlFile, readRuns }, label) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-smoke-'));
  try {
    const result = await runEval(
      {
        name: 'smoke',
        dataset: { id: 'smoke', cases: [{ id: 'one', input: 2, expected: 4 }] },
        task: async (input) => input * 2,
        scorers: [
          {
            name: 'equals',
            version: '1',
            score: ({ output, evalCase }) => ({
              value: Number(output === evalCase.expected),
              pass: output === evalCase.expected,
            }),
          },
        ],
        checks: [rate({ name: 'all' }).atLeast(1)],
      },
      { reporters: [jsonlFile({ dir })] },
    );
    if (!result.summary.ok || result.cases[0]?.outcome !== 'pass') {
      throw new Error(`${label}: unexpected result ${JSON.stringify(result.summary)}`);
    }
    const files = readdirSync(dir);
    const types = files.flatMap((file) =>
      readFileSync(join(dir, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).type),
    );
    if (files.length !== 1 || types[0] !== 'RunStarted' || types.at(-1) !== 'RunCompleted') {
      throw new Error(`${label}: jsonlFile wrote ${files.length} files: ${types.join(', ')}`);
    }
    const read = [];
    for await (const file of readRuns([dir])) read.push(file);
    const [{ runs, problems } = { runs: [], problems: [] }] = read;
    if (read.length !== 1 || problems.length > 0 || runs.length !== 1) {
      throw new Error(`${label}: readRuns found ${JSON.stringify(read)}`);
    }
    // readRuns leaves out the Attachment events, such as the one of each task call.
    const kept = types.filter((type) => type !== 'Attachment');
    if (
      runs[0].runId !== result.runId ||
      !runs[0].complete ||
      runs[0].events.length !== kept.length
    ) {
      throw new Error(`${label}: readRuns read the run wrong: ${JSON.stringify(runs[0])}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The functions of @trialkit/core/util give the results that their documentation promises. */
async function usesUtil({ canonicalJson, sha256Hex, describeValue, isPlainObject }, label) {
  const checks = [
    [canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}'],
    // The SHA-256 of "abc" from FIPS 180-2.
    [await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [describeValue({ n: 12n }), '{"n":"12n"}'],
    [isPlainObject(Object.create(null)) && !isPlainObject([]), true],
  ];
  for (const [actual, expected] of checks) {
    if (actual !== expected) {
      throw new Error(
        `${label}: util gave ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`,
      );
    }
  }
}

/** createSuite gives the tests and the closing call of an eval, with no test runner. */
async function runsSuite({ createSuite, rate }, label) {
  const suite = createSuite({
    name: 'suite',
    dataset: { id: 'suite', cases: [{ id: 'one', input: 3, expected: 6 }] },
    task: async (input) => input * 2,
    scorers: [
      {
        name: 'equals',
        version: '1',
        score: ({ output, evalCase }) => ({
          value: Number(output === evalCase.expected),
          pass: output === evalCase.expected,
        }),
      },
    ],
    checks: [rate({ name: 'all' }).atLeast(1)],
  });
  const names = suite.tests.map((test) => test.name);
  if (suite.name !== 'suite' || names.join() !== 'one,set checks') {
    throw new Error(`${label}: createSuite made the tests ${names.join()} for ${suite.name}`);
  }
  for (const test of suite.tests) {
    const report = await test.run();
    if (report.status !== 'pass' || report.warning !== undefined) {
      throw new Error(`${label}: the test ${test.name} reported ${JSON.stringify(report)}`);
    }
  }
  await suite.close();
}

/** A task that never answers: the trial timeout must end the case in `error`. */
async function timesOutHungTask({ runEval }, label) {
  const { cases } = await runEval(
    {
      name: 'hung',
      dataset: { id: 'hung', cases: [{ id: 'one', input: 0 }] },
      task: () => new Promise(() => {}),
      scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { trialTimeoutMs: 50 },
  );
  if (cases[0]?.outcome !== 'error' || !cases[0].reason?.startsWith('TimeoutError')) {
    throw new Error(`${label}: the hung task ended with ${JSON.stringify(cases[0])}`);
  }
}
