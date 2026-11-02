import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { onTestFinished } from 'vitest';
import type { EvalCase, EvalDefinition, Reporter, Scorer, TrialkitEvent } from '../src/index.js';

/** Reads a file from the repository's spec/ directory. */
export function readSpec<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../../spec/${path}`, import.meta.url), 'utf8')) as T;
}

/**
 * A value with `levels` levels of arrays or objects, the innermost one empty: `[[]]` for 2 levels of
 * `'arrays'`, and `{ k: {} }` for 2 levels of `'objects'`. The loop does not recurse, so a value
 * of 100 000 levels is fine.
 */
export function nested(levels: number, of: 'arrays' | 'objects'): unknown {
  let value: unknown = of === 'arrays' ? [] : {};
  for (let level = 1; level < levels; level++) value = of === 'arrays' ? [value] : { k: value };
  return value;
}

/**
 * A value of a spec fixture as the tests use it. JSON cannot write every value, so a fixture uses
 * tags: an object with the single key `$number` stands for the number `NaN`, `Infinity` or
 * `-Infinity`, an object with the single key `$function` stands for a function, and an object with
 * the single key `$nested` stands for a value with many levels (see `nested`). Every other object,
 * array and scalar stays as it is. See spec/README.md.
 */
export function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first?.[0] === '$number') {
    if (first[1] === 'NaN' || first[1] === 'Infinity' || first[1] === '-Infinity') {
      return Number(first[1]);
    }
    throw new Error(`a fixture has the number tag ${JSON.stringify(first[1])}`);
  }
  if (entries.length === 1 && first?.[0] === '$function') return () => undefined;
  if (entries.length === 1 && first?.[0] === '$nested') {
    // The fixture is ours: the tag has `levels` and `of`.
    const tag = first[1] as { levels: number; of: 'arrays' | 'objects' };
    return nested(tag.levels, tag.of);
  }
  return Object.fromEntries(entries.map(([key, member]) => [key, revive(member)]));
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

/**
 * A step of a scripted task: `error` throws an error with the HTTP status 503, which is about
 * infrastructure, `throw` a plain `TypeError`, which is a failure, and `skip` calls `ctx.skip`.
 */
export type Step = 'pass' | 'fail' | 'error' | 'throw' | 'skip';

/**
 * An eval whose task follows a script per case: each trial takes the next step. `calls` counts the
 * trials per case. It is not enumerable: core refuses a field that a definition does not have. A
 * trial after the last step of its script fails the test that runs it, so that no test passes on
 * the outcome of a script that ran out.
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
  const definition: EvalDefinition<string, string, string> = {
    name: 'scripted',
    dataset: { id: 'scripted', cases },
    scorers: [equals],
    async task(input, ctx) {
      const trial = (calls.get(input) ?? 0) + 1;
      calls.set(input, trial);
      const step = scripts[input]?.[trial - 1];
      if (step === undefined) {
        const message = `scriptedEval: the script of ${input} has no step ${trial}`;
        onTestFinished(() => {
          throw new Error(message);
        });
        throw new Error(message);
      }
      if (step === 'error') {
        throw Object.assign(new Error(`scripted error in ${input} trial ${trial}`), {
          status: 503,
        });
      }
      if (step === 'throw') throw new TypeError(`scripted throw in ${input} trial ${trial}`);
      if (step === 'skip') ctx.skip(`scripted skip in ${input} trial ${trial}`);
      return step === 'pass' ? 'right' : 'wrong';
    },
    ...overrides,
  };
  return Object.defineProperty(definition, 'calls', {
    value: calls,
    enumerable: false,
  }) as EvalDefinition<string, string, string> & { calls: Map<string, number> };
}
