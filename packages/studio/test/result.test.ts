import { readFile } from 'node:fs/promises';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect, it } from 'vitest';
import { loadValue, runValue, savedValue } from '../src/result.js';

type Action = 'load' | 'run' | 'save';
interface Row {
  why: string;
  action: Action;
  value: unknown;
}
const fixtures = JSON.parse(
  await readFile(
    new URL('../../../spec/fixtures/studio-protocol/results.json', import.meta.url),
    'utf8',
  ),
) as { valid: Row[]; invalid: Row[] };
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addSchema(
  JSON.parse(
    await readFile(new URL('../../../spec/schemas/events.schema.json', import.meta.url), 'utf8'),
  ) as object,
);
ajv.addSchema(
  JSON.parse(
    await readFile(
      new URL('../../../spec/schemas/studio-protocol.schema.json', import.meta.url),
      'utf8',
    ),
  ) as object,
);
const parsers = { load: loadValue, run: runValue, save: savedValue };
const definitions = { load: 'loadValue', run: 'runValue', save: 'savedValue' };
const validators = Object.fromEntries(
  Object.entries(definitions).map(([action, name]) => [
    action,
    ajv.compile({ $ref: `https://trialkit.dev/schemas/studio-protocol/1.json#/$defs/${name}` }),
  ]),
);

it.each(fixtures.valid)('accepts $why in the schema and server parser', ({ action, value }) => {
  expect(validators[action]?.(value)).toBe(true);
  expect(parsers[action](value)).toEqual(value);
});

it.each(fixtures.invalid)('rejects $why in the schema and server parser', ({ action, value }) => {
  expect(validators[action]?.(value)).toBe(false);
  expect(() => parsers[action](value)).toThrow(`invalid child ${action} result`);
});
