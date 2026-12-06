import {
  defineEval,
  type ErrorInfo,
  infrastructureError,
  type RedactionRecord,
  type Span,
} from '../src/index.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{
  replace: { from: string; to: string };
  cases: { id: string; input: { text: string }; expected?: string; metadata?: { note: string } }[];
  caseContext: { expected?: unknown; metadata?: unknown }[];
  labels: Record<string, string>;
  config: Record<string, unknown>;
  task: {
    output: string;
    traceId: string;
    metrics: Record<string, number>;
    attachment: unknown;
    log: { message: string; data: unknown };
    span: Span;
  };
  score: { value: number; pass: boolean; reason: string };
  error: ErrorInfo & { cause: ErrorInfo };
  check: { value: number; pass: boolean; reason: string; data: unknown };
  events: { type: string }[];
  capCases: {
    outcome: 'pass' | 'fail' | 'error' | 'skip';
    maxChars?: number;
    value: object;
    expected: object;
  }[];
}>('fixtures/redaction.json');

export const { from: sentinel, to: replacement } = fixture.replace;
export const { events: expectedEvents, capCases, caseContext } = fixture;
export const runOptions = { labels: fixture.labels, config: fixture.config };

export function redactFixture(record: RedactionRecord): RedactionRecord {
  return JSON.parse(JSON.stringify(record).replaceAll(sentinel, replacement)) as RedactionRecord;
}

export function fixtureEval() {
  return defineEval({
    name: 'record-redaction',
    dataset: { cases: fixture.cases },
    task(input, ctx) {
      if (!input.text.includes(sentinel))
        throw new Error('task did not receive the original input');
      ctx.traceId = fixture.task.traceId;
      for (const [name, value] of Object.entries(fixture.task.metrics)) ctx.metric(name, value);
      ctx.attach('notes', fixture.task.attachment);
      ctx.log(fixture.task.log.message, fixture.task.log.data);
      ctx.span(fixture.task.span);
      return fixture.task.output;
    },
    scorers: [
      {
        name: 'answer',
        version: '1',
        score({ evalCase, output, spans }) {
          if (output !== fixture.task.output || spans?.[0]?.name !== fixture.task.span.name) {
            throw new Error('scorer did not receive the original data');
          }
          const { expected, metadata } = evalCase;
          if (evalCase.id === 'wrong') return { ...fixture.score, data: { expected, metadata } };
          const { message, cause, name, stack } = fixture.error;
          throw Object.assign(infrastructureError(message, { cause }), { name, stack });
        },
      },
    ],
    checks: [
      { name: 'coverage', where: ({ id }) => id === 'wrong', evaluate: () => fixture.check },
    ],
  });
}
