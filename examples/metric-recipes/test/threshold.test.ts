import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DecisionAnswer, fromDecisionFunction } from '@trialkit/core';
import { trialContext } from '@trialkit/core/testing';
import { metricJudge } from '@trialkit/judge';
import * as metrics from '@trialkit/judge/metrics';
import { describe, expect, it } from 'vitest';
import { GRID, pickThreshold, thresholdLines } from '../threshold.ts';
import { readSpec } from './support.ts';

/** A question of a decision case: a yes/no value, or the row of another kind of question. */
type Cell = number | { kind?: string; value: number | null; weight?: number; applicable?: boolean };
interface DecisionCase {
  name: string;
  passes: Cell[][];
  fails: Cell[][];
  expected: Spec['cases'][number]['expected'];
}

interface Spec {
  cases: {
    name: string;
    items: 'sentences';
    passes: number[][];
    fails: number[][];
    expected: {
      cases: number;
      passes: number;
      fails: number;
      sweep: [number, number, number][];
      picked: number;
      balanced: number;
    };
  }[];
  printed: { case: string; lines: string[] };
  refusals: { name: string; report: Record<string, unknown>; message: string; recipe?: string }[];
  decision: {
    cases: DecisionCase[];
    reproduction: {
      threshold: number;
      recipes: {
        id: string;
        metric: string;
        cases: { human: boolean; answers: DecisionAnswer[] }[];
      }[];
    };
  };
}

const spec = readSpec<Spec>('metric-recipes/threshold-pick.json');
const script = fileURLToPath(new URL('../threshold.ts', import.meta.url));

/** A development report of one recipe: each case lists the yes probability of each of its checks. */
function reportOf(
  passes: number[][],
  fails: number[][],
  items: 'sentences' | 'claims' = 'sentences',
) {
  const rows = [
    ...passes.map((yes) => [true, yes] as const),
    ...fails.map((yes) => [false, yes] as const),
  ];
  return {
    split: 'development',
    complete: true,
    settings: { items },
    reports: [
      {
        id: 'faithfulness',
        results: rows.map(([human], index) => ({ caseId: `case-${index}`, human })),
        decisionResults: rows.map(([, yes], index) => ({
          caseId: `case-${index}`,
          questions: yes.map((value, check) => ({
            name: `q${check + 1}`,
            probabilities: { yes: value },
          })),
        })),
      },
    ],
  };
}

describe('the threshold pick', () => {
  it('sweeps 0.05 to 1.00 in steps of 0.05, as decimal literals', () => {
    expect(GRID).toEqual([
      0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85,
      0.9, 0.95, 1,
    ]);
  });

  it.each(spec.cases.map((row) => [row.name, row] as const))('%s', (_name, row) => {
    const result = pickThreshold(reportOf(row.passes, row.fails, row.items));
    expect(result.id).toBe('faithfulness');
    expect(result).toMatchObject({
      cases: row.expected.cases,
      passes: row.expected.passes,
      fails: row.expected.fails,
      picked: row.expected.picked,
      balanced: row.expected.balanced,
    });
    expect(result.sweep.map((step) => [step.threshold, step.truePasses, step.trueFails])).toEqual(
      row.expected.sweep,
    );
  });

  it('prints the sweep and the pick', () => {
    const row = spec.cases.find(({ name }) => name === spec.printed.case);
    if (!row) throw new Error('missing case');
    expect(thresholdLines(pickThreshold(reportOf(row.passes, row.fails, row.items)))).toEqual(
      spec.printed.lines,
    );
  });

  it('takes a report with no settings.items as sentences, which is the default', () => {
    const [row] = spec.cases;
    if (!row) throw new Error('missing case');
    const named = reportOf(row.passes, row.fails, 'sentences');
    expect(pickThreshold({ ...named, settings: {} })).toEqual(pickThreshold(named));
    expect(() => pickThreshold(reportOf(row.passes, row.fails, 'claims'))).toThrow(
      'settings.items "sentences" (the default)',
    );
  });

  it.each(spec.refusals.map((row) => [row.name, row] as const))('refuses %s', (_name, row) => {
    let message: string | undefined;
    try {
      pickThreshold(row.report, row.recipe);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(row.message);
  });

  it('names a recipe of a report that holds several', () => {
    const report = reportOf([[0.9]], [[0.1]]);
    const [first] = report.reports;
    report.reports.unshift({
      ...(first as (typeof report.reports)[number]),
      id: 'answer-relevance',
    });
    expect(pickThreshold(report, 'faithfulness').id).toBe('faithfulness');
  });

  it('runs as a command that prints the pick and writes nothing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-threshold-'));
    const printed = spec.cases.find(({ name }) => name === spec.printed.case);
    if (!printed) throw new Error('missing case');
    try {
      const path = join(directory, 'development.json');
      await writeFile(path, JSON.stringify(reportOf(printed.passes, printed.fails, printed.items)));
      const run = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe(`${spec.printed.lines.join('\n')}\n`);
      expect(await readdir(directory)).toEqual(['development.json']);
      await writeFile(path, JSON.stringify({ ...reportOf([[0.9]], [[0.1]]), split: 'holdout' }));
      const refused = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('never on holdout');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('the threshold pick of a decision report', () => {
  /** The row that the decision judge records for a question. */
  const rowOf = (cell: Cell, index: number) =>
    typeof cell === 'number'
      ? {
          name: `q${index + 1}`,
          kind: 'yesNo',
          weight: 1,
          value: cell,
          applicable: true,
          probabilities: { yes: cell, no: 1 - cell },
        }
      : {
          name: `q${index + 1}`,
          kind: 'choice',
          weight: 1,
          applicable: cell.value !== null,
          probabilities: {},
          ...cell,
        };
  const decisionReport = (passes: Cell[][], fails: Cell[][]) => {
    const rows = [
      ...passes.map((cells) => [true, cells] as const),
      ...fails.map((cells) => [false, cells] as const),
    ];
    return {
      split: 'development',
      complete: true,
      decisions: 'fake:decisions',
      reports: [
        {
          id: 'faithfulness',
          results: rows.map(([human], index) => ({ caseId: `case-${index}`, human })),
          decisionResults: rows.map(([, cells], index) => ({
            caseId: `case-${index}`,
            questions: cells.map(rowOf),
          })),
        },
      ],
    };
  };
  const sweepOf = (result: ReturnType<typeof pickThreshold>) =>
    result.sweep.map((step) => [step.threshold, step.truePasses, step.trueFails]);

  it.each(spec.decision.cases.map((row) => [row.name, row] as const))('%s', (_name, row) => {
    const result = pickThreshold(decisionReport(row.passes, row.fails));
    expect(result).toMatchObject({
      cases: row.expected.cases,
      passes: row.expected.passes,
      fails: row.expected.fails,
      picked: row.expected.picked,
      balanced: row.expected.balanced,
    });
    expect(sweepOf(result)).toEqual(row.expected.sweep);
  });

  it('decides a hybrid report, which has an extractor, by its smallest yes probability', () => {
    const [row] = spec.decision.cases;
    if (!row) throw new Error('missing case');
    const hybrid = { ...decisionReport(row.passes, row.fails), extractor: 'fake:extractor' };
    expect(pickThreshold(hybrid)).toEqual(
      pickThreshold(reportOf(row.passes as number[][], row.fails as number[][])),
    );
    expect(sweepOf(pickThreshold(hybrid))).not.toEqual(row.expected.sweep);
  });

  it('picks for any verdict recipe, not for faithfulness only', () => {
    const [row] = spec.decision.cases;
    if (!row) throw new Error('missing case');
    const report = decisionReport(row.passes, row.fails);
    const [first] = report.reports;
    if (!first) throw new Error('missing recipe');
    report.reports = [{ ...first, id: 'citation-grounding' }];
    expect(pickThreshold(report).id).toBe('citation-grounding');
  });

  it('refuses a question row without a value or a weight', () => {
    const report = decisionReport([[0.9]], [[0.1]]);
    const [first] = report.reports;
    const row = first?.decisionResults[0]?.questions[0] as Record<string, unknown>;
    delete row['weight'];
    expect(() => pickThreshold(report)).toThrow(
      'faithfulness: case case-0 question q1 has no value from 0 to 1 and a positive weight',
    );
  });

  // The sweep and the real judge must agree at every threshold, for each verdict metric.
  it.each(spec.decision.reproduction.recipes.map((recipe) => [recipe.id, recipe] as const))(
    'gives the verdicts of the decision judge for %s at every threshold',
    async (_id, recipe) => {
      const metric = (metrics as Record<string, unknown>)[
        `${recipe.metric.split('@')[0]?.replace(/-(.)/g, (_m, c: string) => c.toUpperCase())}V1`
      ] as Parameters<typeof metricJudge>[0];
      const run = async (threshold: number) => {
        const results = [];
        for (const { human, answers } of recipe.cases) {
          const judge = metricJudge(metric, {
            decisions: fromDecisionFunction('fake:decisions', () => ({
              model: 'snapshot',
              answers,
            })),
            threshold,
          } as never);
          const score = await judge.score({
            evalCase: { id: 'c', input: 'input' },
            output: { request: 'Which plan?', sources: ['Pro includes support.'], answer: 'Pro.' },
            ctx: trialContext(),
          } as never);
          results.push({
            human,
            pass: score.pass,
            questions: (score.data as { questions: unknown[] }).questions,
          });
        }
        return results;
      };
      // The rows that the judge records feed the sweep.
      const recorded = await run(0.5);
      const report = {
        split: 'development',
        complete: true,
        decisions: 'fake:decisions',
        reports: [
          {
            id: recipe.id,
            results: recorded.map(({ human }, index) => ({ caseId: `case-${index}`, human })),
            decisionResults: recorded.map(({ questions }, index) => ({
              caseId: `case-${index}`,
              questions: questions as Record<string, unknown>[],
            })),
          },
        ],
      };
      const sweep = pickThreshold(report).sweep;
      for (const step of sweep) {
        const verdicts = await run(step.threshold);
        expect({
          threshold: step.threshold,
          truePasses: verdicts.filter(({ human, pass }) => human && pass).length,
          trueFails: verdicts.filter(({ human, pass }) => !(human || pass)).length,
        }).toEqual(step);
      }
      expect(
        sweep.find((step) => step.threshold === spec.decision.reproduction.threshold),
      ).toBeDefined();
    },
  );
});
