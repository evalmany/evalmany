import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineEval, type EvalDefinition } from '@evalmany/core';
import { isPlainObject } from '@evalmany/core/util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { type StudioDefinition, studio } from '../src/index.js';
import { parseRequest } from '../src/protocol.js';

interface Config {
  model: string;
  temperature: number;
}

function loadExtraConfig(): Config & { storeOnly: boolean } {
  return { model: 'fake', temperature: 0, storeOnly: true };
}

function definition() {
  return {
    eval: (config: Config) =>
      defineEval({
        name: 'test',
        dataset: { cases: [{ id: 'one', input: 'question', expected: 'answer' }] },
        task: (input) => `${config.model}:${input}`,
        scorers: [{ name: 'fake', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    config: { load: () => ({ model: 'fake', temperature: 0 }), save: () => {} },
  };
}

describe('studio', () => {
  it('infers config and eval types from eval without generic arguments', () => {
    const value = studio({
      eval: (config: Config) => {
        expectTypeOf(config.model).toEqualTypeOf<string>();
        return definition().eval(config);
      },
      runOptions: (config) => ({ labels: { model: config.model } }),
      config: {
        load: loadExtraConfig,
        save: (next, { loaded }) => {
          expectTypeOf(next).toEqualTypeOf<Config>();
          expectTypeOf(loaded).toEqualTypeOf<Config>();
        },
      },
    });
    expectTypeOf(value).toEqualTypeOf<StudioDefinition<Config, string, string, string>>();
    expectTypeOf(value.eval({ model: 'fake', temperature: 0 })).toEqualTypeOf<
      EvalDefinition<string, string, string>
    >();
    expect(value.config.load()).toEqual({ model: 'fake', temperature: 0, storeOnly: true });
  });

  it('does not infer an incompatible load result as part of the config type', () => {
    studio({
      eval: definition().eval,
      config: {
        // @ts-expect-error The eval takes Config, not an object with a numeric model.
        load: () => ({ model: 3, temperature: 0 }),
        save: () => {},
      },
    });
  });

  it('does not widen eval config from a named loader', () => {
    const load = (): Config => ({ model: 'fake', temperature: 0 });
    studio({
      eval: (config: Config & { temperature: 0 }) => definition().eval(config),
      config: {
        // @ts-expect-error The loader can return temperatures other than zero.
        load,
        save: () => {},
      },
    });
  });

  it('infers the config of a test-file studio from its loader', () => {
    const value = studio({
      test: { runner: 'vitest', file: './eval.test.ts', args: ['--project', 'evals'] },
      config: {
        load: () => ({ prompt: 'saved' }),
        save: (next, { loaded }) => {
          expectTypeOf(next.prompt).toEqualTypeOf<string>();
          expectTypeOf(loaded.prompt).toEqualTypeOf<string>();
        },
      },
      runOptions: (config) => ({ labels: { prompt: config.prompt } }),
    });
    expect(value.test.runner).toBe('vitest');
  });

  it.each([
    [{ config: definition().config }, 'exactly one of eval or test'],
    [{ ...definition(), test: { runner: 'jest', file: 'x' } }, 'exactly one of eval or test'],
    [{ config: definition().config, test: null }, 'test must be an object'],
    [{ config: definition().config, test: { runner: 'mocha', file: 'x' } }, 'test.runner'],
    [{ config: definition().config, test: { runner: 'jest', file: '' } }, 'test.file'],
    [
      { config: definition().config, test: { runner: 'jest', file: resolve('x') } },
      'test.file must be relative',
    ],
    [{ config: definition().config, test: { runner: 'jest', file: 'x', args: [1] } }, 'test.args'],
    [
      { config: definition().config, test: { runner: 'jest', file: 'x', typo: true } },
      'unknown field',
    ],
  ])('validates the exclusive test form at creation', (input, message) => {
    expect(() => studio(input as unknown as StudioDefinition<Config, string, string>)).toThrow(
      message,
    );
  });

  it('returns the same frozen definition without adding a property', () => {
    const original = Object.freeze(definition());
    expect(studio(original)).toBe(original);
    expect(Reflect.ownKeys(original)).toEqual(['eval', 'config']);
  });

  it.each([
    [null, 'studio definition must be an object, got null'],
    [{ ...definition(), eval: 3 }, 'eval must be a function, got 3'],
    [{ ...definition(), runOptions: null }, 'runOptions must be a function, got null'],
    [{ ...definition(), config: null }, 'config must be an object, got null'],
    [
      { ...definition(), config: { load: 1, save: () => {} } },
      'config.load must be a function, got 1',
    ],
    [
      { ...definition(), config: { load: () => ({}), save: 'x' } },
      'config.save must be a function, got "x"',
    ],
    [{ ...definition(), cases: [] }, 'cases must be an object, got []'],
    [{ ...definition(), cases: { load: false } }, 'cases.load must be a function, got false'],
    [
      { ...definition(), cases: { load: () => [], save: 4 } },
      'cases.save must be a function, got 4',
    ],
    [{ ...definition(), typo: true }, 'studio definition: unknown field "typo"'],
    [
      { ...definition(), config: { ...definition().config, typo: true } },
      'config: unknown field "typo"',
    ],
    [{ ...definition(), cases: { load: () => [], typo: true } }, 'cases: unknown field "typo"'],
  ])('refuses invalid definitions at creation', (input, message) => {
    expect(() => studio(input as StudioDefinition<Config, string, string, string>)).toThrow(
      message,
    );
  });
});

interface RequestFixtures {
  valid: { why: string; line: string }[];
  invalid: { why: string; line: string; message: string }[];
}

const requests = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/studio-protocol/requests.json', import.meta.url),
    'utf8',
  ),
) as RequestFixtures;
const schema = JSON.parse(
  readFileSync(
    new URL('../../../spec/schemas/studio-protocol.schema.json', import.meta.url),
    'utf8',
  ),
) as object;
const eventsSchema = JSON.parse(
  readFileSync(new URL('../../../spec/schemas/events.schema.json', import.meta.url), 'utf8'),
) as object;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addSchema(eventsSchema);
ajv.addSchema(schema);
const validRequest = ajv.compile({
  $ref: 'https://evalmany.com/schemas/studio-protocol/1.json#/$defs/request',
});
const validLine = ajv.compile({ $ref: 'https://evalmany.com/schemas/studio-protocol/1.json' });
const validRunRequest = ajv.compile({
  $ref: 'https://evalmany.com/schemas/studio-protocol/1.json#/$defs/run',
});

function assertRunSchemaReason(value: unknown, message: string): void {
  if (!isPlainObject(value) || value['action'] !== 'run') return;
  expect(validRunRequest(value)).toBe(false);
  const field = /^request\.(\w+)/.exec(message)?.[1];
  for (const error of validRunRequest.errors ?? []) {
    if (field) {
      expect(
        error.instancePath === `/${field}` ||
          error.instancePath.startsWith(`/${field}/`) ||
          error.params['missingProperty'] === field ||
          error.params['property'] === field,
      ).toBe(true);
    } else {
      expect(error.params['additionalProperty']).toBe('extra');
    }
  }
}

describe('protocol request fixtures', () => {
  it.each(requests.valid)('accepts $why in both parser and schema', ({ line }) => {
    expect(parseRequest(line)).toEqual(JSON.parse(line));
    expect(validRequest(JSON.parse(line))).toBe(true);
  });

  it.each(requests.invalid)('refuses $why with the specified message', ({ line, message }) => {
    try {
      parseRequest(line);
      expect.fail('invalid request was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(message);
    }
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    expect(validRequest(value)).toBe(false);
    assertRunSchemaReason(value, message);
  });

  it('checks aborts, result alternatives and the referenced event schema', () => {
    expect(validLine({ action: 'abort' })).toBe(true);
    expect(validLine({ action: 'abort', extra: true })).toBe(false);
    expect(validLine({ type: 'timeout', ms: 600_000 })).toBe(true);
    expect(validLine({ type: 'timeout', ms: 0 })).toBe(false);
    expect(validLine({ type: 'timeout', ms: 2 ** 31 })).toBe(false);
    expect(validLine({ type: 'timeout', ms: 1, extra: true })).toBe(false);
    expect(validLine({ type: 'result', ok: true, value: { saved: true } })).toBe(true);
    expect(validLine({ type: 'result', ok: true, error: { name: 'Error', message: 'bad' } })).toBe(
      false,
    );
    expect(validLine({ type: 'result', ok: false, error: { name: 'Error', message: 'bad' } })).toBe(
      true,
    );
    expect(validLine({ type: 'event', event: { type: 'RunStarted' } })).toBe(false);
    expect(
      validLine({
        type: 'result',
        ok: true,
        value: {
          evalName: '',
          config: {},
          cases: [],
          casesEditable: false,
          casesFromRun: true,
          policy: null,
          scorers: [],
        },
      }),
    ).toBe(true);
    expect(
      validLine({
        type: 'result',
        ok: true,
        value: { runId: 'id', file: 'run.jsonl', cases: [{ id: 'a', input: 1 }] },
      }),
    ).toBe(true);
  });
});
