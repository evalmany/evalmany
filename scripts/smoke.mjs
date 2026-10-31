// Loads the built @trialkit/core and @trialkit/core/node through `import` and through `require`.
// With each, it runs an eval that writes JSON Lines with jsonlFile, and an eval whose subject never
// answers, which trialTimeoutMs must end in `error`. `pnpm smoke` runs this file in Node.js, and
// also in Bun and Deno when they are installed: each as a plain script, with no test runner that
// keeps the process alive.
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
  }),
  require: () => ({ ...requireModule('@trialkit/core'), ...requireModule('@trialkit/core/node') }),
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
  await timesOutHungSubject(trialkit, running);
  running = undefined;
  console.log(`✓ ${runtime}: @trialkit/core and @trialkit/core/node through ${how}`);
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

/** A passing eval with a jsonlFile reporter: it writes one file, from RunStarted to RunCompleted. */
async function writesJsonLines({ runEval, rate, jsonlFile }, label) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-smoke-'));
  try {
    const result = await runEval(
      {
        name: 'smoke',
        dataset: { id: 'smoke', cases: [{ id: 'one', input: 2, expected: 4 }] },
        subject: async (input) => input * 2,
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A subject that never answers: the trial timeout must end the case in `error`. */
async function timesOutHungSubject({ runEval }, label) {
  const { cases } = await runEval(
    {
      name: 'hung',
      dataset: { id: 'hung', cases: [{ id: 'one', input: 0 }] },
      subject: () => new Promise(() => {}),
      scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { trialTimeoutMs: 50 },
  );
  if (cases[0]?.outcome !== 'error' || !cases[0].reason?.startsWith('TimeoutError')) {
    throw new Error(`${label}: the hung subject ended with ${JSON.stringify(cases[0])}`);
  }
}
