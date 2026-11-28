import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { infrastructureError, misuseError } from '../src/errors.js';
import { runEval, type SetCheck, type TrialkitEvent } from '../src/index.js';

interface ErrorCases {
  cases: { name: string; message: string; kind: string; outcome: string; errorClass?: string }[];
}
const fixture: ErrorCases = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/error-events.json', import.meta.url), 'utf8'),
);
const rows = fixture.cases;
function thrown(row: (typeof rows)[number]): Error {
  if (row.kind === 'infrastructure') return infrastructureError(row.message);
  if (row.kind === 'misuse') return misuseError(row.message);
  return new Error(row.message);
}
const dataset = { cases: [{ id: 'only', input: 'input' }] };
const scorers = [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }];

describe('recorded error classes', () => {
  it.each(rows)('records the task classification before serialization: $name', async (row) => {
    const events: TrialkitEvent[] = [];
    const result = await runEval(
      {
        name: row.name,
        dataset,
        scorers,
        task: () => {
          throw thrown(row);
        },
      },
      {
        reporters: [
          {
            onEvent: (received) => {
              events.push(received);
            },
          },
        ],
      },
    );
    const event = events.find((completed) => completed.type === 'TrialCompleted');
    expect(event?.outcome).toBe(row.outcome);
    expect(event?.errorClass).toBe(row.errorClass);
    expect(event?.error?.message).toBe(row.message);
    expect(result.cases[0]?.trials[0]?.errorClass).toBe(row.errorClass);
    const recorded = JSON.parse(JSON.stringify(event));
    expect(recorded.errorClass).toBe(row.errorClass);
  });

  it.each(rows)('records the check classification before serialization: $name', async (row) => {
    const events: TrialkitEvent[] = [];
    const checks: SetCheck[] = [
      {
        name: 'quality',
        evaluate: () => {
          throw thrown(row);
        },
      },
    ];
    await runEval(
      { name: row.name, dataset, scorers, task: () => 'answer', checks },
      {
        reporters: [
          {
            onEvent: (received) => {
              events.push(received);
            },
          },
        ],
      },
    );
    const event = events.find((completed) => completed.type === 'CheckCompleted');
    expect(event?.outcome).toBe(row.outcome);
    expect(event?.errorClass).toBe(row.errorClass);
    expect(event?.reason).toContain(row.message);
    expect(JSON.parse(JSON.stringify(event)).errorClass).toBe(row.errorClass);
  });

  it('records validation and a throwing where predicate as misuse', async () => {
    const result = await runEval({
      name: 'invalid-checks',
      dataset,
      scorers,
      task: () => 'answer',
      checks: [
        { name: 'result', evaluate: () => ({ value: Number.NaN, pass: true }) },
        {
          name: 'where',
          where: () => {
            throw new Error('bad filter');
          },
          evaluate: () => ({ value: 1, pass: true }),
        },
        { name: 'empty', where: () => false, evaluate: () => ({ value: 1, pass: true }) },
      ],
    });
    expect(result.checks.map(({ outcome, errorClass }) => [outcome, errorClass])).toEqual([
      ['error', 'misuse'],
      ['error', 'misuse'],
      ['error', 'misuse'],
    ]);
  });
});
