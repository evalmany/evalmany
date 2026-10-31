// Loads the built @trialkit/core through `import` and through `require`, and runs a small eval with
// each. `pnpm smoke` runs it in Node.js, and also in Bun and Deno when they are installed.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const loaders = {
  import: () => import('@trialkit/core'),
  require: () => createRequire(import.meta.url)('@trialkit/core'),
};

const runtime = globalThis.Deno ? 'deno' : globalThis.Bun ? 'bun' : 'node';
for (const [how, load] of Object.entries(loaders)) {
  const { runEval, rate } = await load();
  const result = await runEval({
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
  });
  if (!result.summary.ok || result.cases[0]?.outcome !== 'pass') {
    throw new Error(`${runtime} ${how}: unexpected result ${JSON.stringify(result.summary)}`);
  }
  console.log(`✓ ${runtime}: @trialkit/core through ${how}`);
}

// From Node.js, run the same file in the other runtimes that are installed.
if (runtime === 'node') {
  const file = fileURLToPath(import.meta.url);
  for (const [command, args] of [
    ['bun', [file]],
    ['deno', ['run', '-A', file]],
  ]) {
    const { error, status } = spawnSync(command, args, { stdio: 'inherit' });
    if (error?.code === 'ENOENT') console.log(`- ${command}: not installed, skipped`);
    else if (error || status !== 0) process.exitCode = 1;
  }
}
