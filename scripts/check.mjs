import { spawn } from 'node:child_process';
import { pnpmCommand } from './child-process.mjs';
import { worktreeChanges } from './ci-scope.mjs';

const mergeBase = 'origin/main';

function isReleaseInput(path) {
  if (!path.includes('/')) return true;
  if (/^(?:packages|python)\/[^/]+\//.test(path)) return !/^[^/]+\/[^/]+\/tests?\//.test(path);
  return (
    /^(?:spec|fixtures|scripts|\.github|api)\//.test(path) ||
    /^examples\/[^/]+\/package\.json$/.test(path)
  );
}

function canSkipReleaseChecks(cwd) {
  let worktree;
  try {
    worktree = worktreeChanges(mergeBase, cwd);
  } catch {
    return false;
  }
  return !worktree.changes.some(({ path }) => isReleaseInput(path));
}

export function planCheck({ merge = false, cwd = process.cwd() } = {}) {
  const skipped = merge && canSkipReleaseChecks(cwd) ? ['verify:packages', 'test:contract'] : [];
  const laneB = ['test:replay-sdks', 'verify:packages', 'smoke', 'parity', 'test:contract'];
  return {
    phases: [
      [
        {
          lane: 'setup',
          steps: ['refresh:check', 'lint', 'typecheck', 'build', 'check:api', 'sync:python'],
        },
      ],
      [
        { lane: 'A', steps: ['test'] },
        { lane: 'B', steps: laneB.filter((step) => !skipped.includes(step)) },
      ],
      [{ lane: 'finish', steps: ['check:docs', 'check:changed'] }],
    ],
    skipped,
  };
}

function captureStep([bin, ...prefix], step) {
  const command = step === 'test' ? ['test:prepared'] : step.split(' ');
  return new Promise((resolve) => {
    const child = spawn(bin, [...prefix, 'run', ...command], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const output = [];
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (text) => output.push(text));
    }
    child.once('error', (error) => output.push(`${error.message}\n`));
    child.once('close', (code, signal) => {
      if (signal) output.push(`pnpm ${step} stopped by ${signal}\n`);
      else if (code !== 0) output.push(`pnpm ${step} exited with status ${code}\n`);
      resolve({ ok: code === 0, output: output.join('') });
    });
  });
}

export const secondsSince = (start) => ((performance.now() - start) / 1000).toFixed(1);
const status = (ok) => (ok ? 'ok' : 'FAILED');

export async function runLane({ lane, steps }, pnpm) {
  const results = [];
  for (const step of steps) {
    const start = performance.now();
    const { ok, output } = await captureStep(pnpm, step);
    const seconds = secondsSince(start);
    console.log(`== ${step} (${lane}) ${seconds} s ${status(ok)}`);
    if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
    results.push({ step, lane, seconds, ok });
    if (!ok) break;
  }
  return results;
}

export function printTimes(results, elapsed) {
  const width = (key, title) =>
    Math.max(title.length, ...results.map((result) => result[key].length));
  const [stepWidth, laneWidth] = [width('step', 'Step'), width('lane', 'Lane')];
  const row = (step, lane, seconds, state) =>
    `${step.padEnd(stepWidth)}  ${lane.padEnd(laneWidth)}  ${seconds.padStart(7)}  ${state}`;
  console.log(`\n${row('Step', 'Lane', 'Seconds', 'Status')}`);
  for (const { step, lane, seconds, ok } of results)
    console.log(row(step, lane, seconds, status(ok)));
  console.log(`Total wall time: ${elapsed} s`);
}

async function main(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--merge')) {
    throw new Error('Usage: pnpm check or pnpm check:merge');
  }
  const pnpm = pnpmCommand();
  const { phases, skipped } = planCheck({ merge: args[0] === '--merge' });
  for (const step of skipped)
    console.log(`Skip ${step}: no release inputs changed since ${mergeBase}.`);

  const start = performance.now();
  const results = [];
  let failed = false;
  for (const phase of phases) {
    const finished = (await Promise.all(phase.map((lane) => runLane(lane, pnpm)))).flat();
    results.push(...finished);
    failed = finished.some(({ ok }) => !ok);
    if (failed) break;
  }
  printTimes(results, secondsSince(start));
  return failed ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
