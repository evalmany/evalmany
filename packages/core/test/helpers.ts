import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { EvalCase, EvalDefinition, Reporter, Scorer, TrialkitEvent } from '../src/index.js';

/** Reads a file from the repository's spec/ directory. */
export function readSpec<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../../spec/${path}`, import.meta.url), 'utf8')) as T;
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
const validateEvent = ajv.compile(readSpec('schemas/events.schema.json'));

/** Throws when an event does not match spec/schemas/events.schema.json. */
export function assertValidEvent(event: unknown): void {
  if (!validateEvent(event)) {
    throw new Error(
      `invalid event ${JSON.stringify(event)}: ${ajv.errorsText(validateEvent.errors)}`,
    );
  }
}

/** A reporter that keeps the events, after a JSON round trip, and checks them against the schema. */
export function memoryReporter(): Reporter & { events: TrialkitEvent[] } {
  const events: TrialkitEvent[] = [];
  return {
    events,
    onEvent(event) {
      const copy = JSON.parse(JSON.stringify(event)) as TrialkitEvent;
      assertValidEvent(copy);
      events.push(copy);
    },
  };
}

/** Passes when the output equals the expected value. */
export const equals: Scorer<unknown, unknown, unknown> = {
  name: 'equals',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return {
      value: pass ? 1 : 0,
      pass,
      reason: `expected ${String(evalCase.expected)}, got ${String(output)}`,
    };
  },
};

export type Step = 'pass' | 'fail' | 'error';

/**
 * An eval whose subject follows a script per case: each trial takes the next step.
 * `calls` counts the trials per case.
 */
export function scriptedEval(
  scripts: Record<string, Step[]>,
  overrides: Partial<EvalDefinition<string, string, string>> = {},
): EvalDefinition<string, string, string> & { calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const cases: EvalCase<string, string>[] = Object.keys(scripts).map((id) => ({
    id,
    input: id,
    expected: 'right',
  }));
  return {
    name: 'scripted',
    dataset: { id: 'scripted', cases },
    scorers: [equals],
    calls,
    async subject(input) {
      const attempt = (calls.get(input) ?? 0) + 1;
      calls.set(input, attempt);
      const step = scripts[input]?.[attempt - 1] ?? 'error';
      if (step === 'error') throw new Error(`scripted error in ${input} trial ${attempt}`);
      return step === 'pass' ? 'right' : 'wrong';
    },
    ...overrides,
  };
}
