import { readFileSync } from 'node:fs';
import type { Scorer } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { calibrate, type JudgeIdentity } from '../src/index.js';
import {
  choiceText,
  fakeModel,
  looseMetricJudge,
  rejection,
  shippedMetrics,
  verdictText,
} from './helpers.js';

// spec/fixtures/calibration-report.json pins what `calibrate` reports about the judge and the
// interval of the agreement, and when it refuses. The Python judge reads the same file.

/** What the judge of a case replies: a verdict, a class label, or text that no judge can read. */
type Reply = boolean | string | { text: string };

interface JudgeSpec {
  metric?: string;
  model?: string;
  replyModel?: string;
  rubric?: string;
  prompt?: { system: string; user: string };
  temperature?: number;
  record?: unknown;
}
interface CaseRow {
  id: string;
  judge?: string;
  label: boolean | string;
  reply: Reply;
}
interface Row {
  why: string;
  judge?: string;
  cases: CaseRow[];
  report?: {
    judge: string | null;
    n: number;
    agreement: number | null;
    agreementInterval: { low: number; high: number };
    errors: string[];
  };
  error?: string;
}
interface Fixture {
  identities: Record<string, JudgeIdentity>;
  judges: Record<string, JudgeSpec>;
  rows: Row[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/calibration-report.json', import.meta.url), 'utf8'),
) as Fixture;
const metrics = shippedMetrics();

function metricOf(name: string) {
  const found = metrics.find(({ template }) => `${template.id}@${template.version}` === name);
  if (found === undefined)
    throw new Error(`the fixture names ${name}, which is no built-in metric`);
  return found;
}

function replyText(reply: Reply): string {
  if (typeof reply === 'boolean') return verdictText(reply);
  return typeof reply === 'string' ? choiceText(reply) : reply.text;
}

/** The scorer of a named judge. A model finds the reply of its case by the case id in the prompt. */
function scorerOf(
  spec: JudgeSpec,
  replies: ReadonlyMap<string, Reply>,
): Scorer<unknown, unknown, unknown> {
  const { metric, model = 'fake:judge', replyModel, rubric, temperature, prompt } = spec;
  if (metric === undefined) {
    return {
      name: 'plain',
      version: '1',
      score({ evalCase }) {
        const pass = replies.get(evalCase.id) === true;
        const data = 'record' in spec ? { data: { judge: spec.record } } : {};
        return { value: pass ? 1 : 0, pass, reason: 'plain', ...data };
      },
    };
  }
  return looseMetricJudge(metricOf(metric), {
    model: fakeModel(({ messages }) => {
      const user = messages[1]?.content ?? '';
      const found = [...replies].find(([id]) => user.includes(`[${id}]`));
      if (found === undefined) throw new Error('the prompt names no case of the row');
      const text = replyText(found[1]);
      return replyModel === undefined ? text : { text, model: replyModel };
    }, model),
    ...(rubric !== undefined && { rubric }),
    ...(temperature !== undefined && { temperature }),
    ...(prompt !== undefined && { prompt }),
  });
}

/** One scorer that gives each case to the judge that the row names for it. */
function routerOf(row: Row): Scorer<unknown, unknown, unknown> {
  const replies = new Map(row.cases.map(({ id, reply }) => [id, reply] as const));
  const scorers = new Map(
    Object.entries(fixture.judges).map(([name, spec]) => [name, scorerOf(spec, replies)] as const),
  );
  const judgeOf = new Map(row.cases.map(({ id, judge }) => [id, judge ?? row.judge] as const));
  return {
    name: 'router',
    version: '1',
    score(args) {
      const name = judgeOf.get(args.evalCase.id);
      const scorer = name === undefined ? undefined : scorers.get(name);
      if (scorer === undefined) throw new Error(`the row names no judge for ${args.evalCase.id}`);
      return scorer.score(args);
    },
  };
}

describe('the calibration report fixture', () => {
  it('has rows that report, rows that refuse, and a row for each kind of judge record', () => {
    expect(fixture.rows.some((row) => row.report?.judge === null && row.report.n === 0)).toBe(true);
    expect(fixture.rows.some((row) => row.report?.judge === null && row.report.n > 0)).toBe(true);
    expect(fixture.rows.filter((row) => row.error !== undefined).length).toBeGreaterThan(5);
    expect(Object.keys(fixture.identities).length).toBeGreaterThan(1);
  });

  it.each(fixture.rows)('$why', async (row) => {
    const labeled = row.cases.map(({ id, label }) => ({
      evalCase: { id, input: 'input' },
      output: { request: `[${id}]`, answer: 'an answer', sources: ['a source'] },
      label,
    }));
    if (row.error !== undefined) {
      const error = await rejection(calibrate(routerOf(row), labeled));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(row.error);
      return;
    }
    const expected = row.report;
    if (expected === undefined) throw new Error('a row has a report or an error');
    const report = await calibrate(routerOf(row), labeled);
    expect(report.judge).toEqual(
      expected.judge === null ? null : fixture.identities[expected.judge],
    );
    expect(report.n).toBe(expected.n);
    expect(Number.isNaN(report.agreement) ? null : report.agreement).toBe(expected.agreement);
    expect(report.agreementInterval).toEqual(expected.agreementInterval);
    expect(report.errors.map(({ caseId }) => caseId)).toEqual(expected.errors);
  });
});
