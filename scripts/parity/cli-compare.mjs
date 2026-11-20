// Compare the actual CLI JSON bytes and exit status for generated, complete histories.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { main } from '../../packages/cli/dist/esm/cli.js';
import { expectSame } from './check.mjs';

const cases = fc.array(
  fc.record({
    base: fc.nat({ max: 8 }),
    head: fc.nat({ max: 8 }),
    gated: fc.boolean(),
    error: fc.boolean(),
  }),
  { minLength: 1, maxLength: 7 },
);
const scenarioArbitrary = fc.record({
  baseTrials: fc.integer({ min: 1, max: 8 }),
  headTrials: fc.integer({ min: 1, max: 8 }),
  cases,
  fail: fc.boolean(),
  rate: fc.boolean(),
  k: fc.boolean(),
});
const names = ['case-10', 'case-2', '😀', 'é', 'case-01', 'z', 'case-1'];

function trialEvents(event, caseId, trials, passes, errored) {
  const lines = [];
  for (let trial = 1; trial <= trials; trial++) {
    let outcome = trial <= passes ? 'pass' : 'fail';
    if (errored && trial === trials) outcome = 'error';
    lines.push(event('TrialStarted', { caseId, trial }));
    lines.push(
      event('TrialCompleted', { caseId, trial, outcome, scores: [], durationMs: trial / 10 }),
    );
  }
  return lines;
}

function caseEvents(event, item, index, trials, side) {
  const caseId = names[index];
  const errored = side === 'head' && index > 0 && item.error;
  const passes = item[side] % (trials + (errored ? 0 : 1));
  let outcome = passes > trials / 2 ? 'pass' : 'fail';
  if (errored) outcome = 'error';
  return {
    outcome,
    lines: [
      event('CaseStarted', { caseId, tags: item.gated ? ['regression'] : ['plain'] }),
      ...trialEvents(event, caseId, trials, passes, errored),
      event('CaseCompleted', {
        caseId,
        outcome,
        passes,
        failures: trials - passes - (errored ? 1 : 0),
        errors: errored ? 1 : 0,
      }),
    ],
  };
}

function events(input, side) {
  const base = side === 'base';
  const runId = base ? 'base-run' : 'head-run';
  const time = base ? '2026-11-01T10:00:00.000Z' : '2026-11-02T10:00:00.000Z';
  const trials = base ? input.baseTrials : input.headTrials;
  const event = (type, fields) => ({ schemaVersion: 1, runId, time, type, ...fields });
  const lines = [
    event('RunStarted', {
      evalName: 'eval-2',
      dataset: { id: 'cases', hash: `sha256:${'0'.repeat(64)}`, size: input.cases.length },
      library: { name: '@trialkit/core', version: '0.1.0' },
      policy: { trials, verdict: 'majority', earlyStop: false, errorRetries: 0 },
      labels: { model: 'fake:model', prompt: base ? 'v1' : 'v2' },
    }),
  ];
  const totals = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  for (const [index, item] of input.cases.entries()) {
    const result = caseEvents(event, item, index, trials, side);
    totals[result.outcome]++;
    lines.push(...result.lines);
  }
  lines.push(
    event('RunCompleted', {
      summary: {
        cases: totals,
        checks: { pass: 0, fail: 0, error: 0, skip: 0 },
        ok: totals.fail === 0 && totals.error === 0,
        durationMs: 10,
      },
    }),
  );
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

function firstDifference(actual, expected) {
  let index = 0;
  while (index < actual.length && actual[index] === expected[index]) index++;
  const start = Math.max(0, index - 50);
  return `${index}: TypeScript ${JSON.stringify(actual.slice(start, index + 100))}, Python ${JSON.stringify(expected.slice(start, index + 100))}`;
}

export function cliCompareProperties(oracle, { directory }) {
  return [
    {
      name: 'CLI compare JSON',
      runs: 100,
      seed: 862491,
      arbitrary: scenarioArbitrary,
      async predicate(input) {
        const base = join(directory, 'cli-base.jsonl');
        const head = join(directory, 'cli-head.jsonl');
        writeFileSync(base, events(input, 'base'));
        writeFileSync(head, events(input, 'head'));
        const args = ['compare', base, head, '--format', 'json'];
        if (input.fail) args.push('--fail-on-regression');
        if (!input.rate) args.push('--no-gate-rate');
        if (input.k) args.push('--k', '1,2');
        let stdout = '';
        let stderr = '';
        const code = await main(args, {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        });
        const result = await oracle.ask({ op: 'cliCompare', args });
        const difference =
          result.ok && stdout !== result.ok.stdout ? firstDifference(stdout, result.ok.stdout) : '';
        expectSame({ ok: { code, stdout, stderr } }, result, difference);
        return true;
      },
    },
  ];
}
