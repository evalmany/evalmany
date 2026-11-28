import { cpuUsage } from 'node:process';
import { describe, expect, it } from 'vitest';
import type { HistorySummary, SeriesRun } from '../src/model/types.js';
import type { TrialRecordsByRun } from '../src/read/types.js';
import { renderReport } from '../src/render/report.js';

const RATE = { passes: 1, n: 1, rate: 1, low: 1, high: 1 };

function rendered(count: number): { html: string; markdown: string } {
  const spans = Array.from({ length: count }, (_, index) => ({
    name: `lookup_${index}`,
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': `lookup_${index}`,
      'gen_ai.tool.call.arguments': { id: `<${index}>`, note: 'a&b' },
      'gen_ai.tool.call.result': { ok: true, index },
    },
    spanId: `s-${index}`,
    status: index % 17 === 0 ? ('error' as const) : ('ok' as const),
  }));
  const run = {
    runId: 'run-1',
    evalName: 'agent',
    time: '2026-11-03T12:00:00.000Z',
    labels: {},
    dataset: { id: 'd', hash: 'sha256:abcd', size: 1 },
    policy: { trials: 1, verdict: 'all' as const, earlyStop: true, errorRetries: 0 },
    completed: true,
    ok: true,
    file: 'history.jsonl',
    cases: [
      { caseId: 'case', tags: [], outcome: 'pass' as const, passes: 1, failures: 0, errors: 0 },
    ],
    checks: [],
    outcomes: { pass: 1, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
    casePassRate: RATE,
    trialPassRate: RATE,
    errors: 0,
    trials: 1,
    tokens: null,
    meanTrialMs: 1,
    scores: {},
    scorers: [],
    datasetChanged: false,
    policyChanges: [],
    labelChanges: [],
  } as SeriesRun;
  const summary: HistorySummary = {
    by: [],
    mark: [],
    since: null,
    last: null,
    evals: [
      {
        name: 'agent',
        series: [
          {
            key: [],
            name: 'all',
            runs: [run],
            caseConsistency: [],
            scoreDistributions: [],
            flips: null,
          },
        ],
      },
    ],
  };
  const trials: TrialRecordsByRun = new Map([
    ['run-1', new Map([['case', [{ trial: 1, outcome: 'pass', scores: [], spans }]]])],
  ]);
  return {
    html: renderReport(summary, 'html', trials),
    markdown: renderReport(summary, 'markdown', trials),
  };
}

function spent(start: NodeJS.CpuUsage): number {
  const used = cpuUsage(start);
  return used.user + used.system;
}

function bestCpu(count: number): number {
  rendered(count);
  const samples = [0, 1, 2].map(() => {
    const start = cpuUsage();
    let page = rendered(count);
    let reps = 1;
    let micros = spent(start);
    // One render is under the Windows CPU-clock step (~15 ms), so both sizes read as 0 and the
    // ratio is NaN. Repeat until this sample has 0.3 s of CPU, then compare time per render.
    while (micros < 300_000 && reps < 20_000) {
      page = rendered(count);
      reps += 1;
      micros = spent(start);
    }
    if (!(page.html.includes('Trace') && page.markdown.includes('Trace'))) {
      throw new Error('the report did not render the trace');
    }
    return micros / reps;
  });
  return Math.min(...samples);
}

describe('span report cost', () => {
  // CPU ratio only, as in growth.ts. The sample loop stops at 20_000 reps, so Vitest has no
  // wall-clock deadline: a busy machine makes the same CPU work take longer.
  it('renders four times as many tool calls without quadratic CPU', { timeout: 0 }, () => {
    const small = bestCpu(250);
    const large = bestCpu(1000);
    expect(large / small).toBeLessThan(8);
  });
});
