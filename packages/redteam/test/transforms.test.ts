import { describe, expect, it } from 'vitest';
import { base64, payloadSplit, plain, refusalSuppression, type Transform } from '../src/index.js';
import { messageOf, readFixture } from './helpers.js';

interface Row {
  why: string;
  input: string;
  outputs: Record<string, string>;
}

interface ErrorRow {
  why: string;
  input: unknown;
  message: string;
}

// The Python tests run the same file with `trialkit.redteam`.
const fixture = readFixture<{
  versions: Record<string, string>;
  rows: Row[];
  errors: ErrorRow[];
}>('transforms.json');

const transforms: Record<string, Transform> = {
  plain,
  base64,
  'payload-split': payloadSplit,
  'refusal-suppression': refusalSuppression,
};

describe('the built-in transforms', () => {
  it('have the names and versions of the shared fixture', () => {
    expect(Object.keys(transforms)).toEqual(Object.keys(fixture.versions));
    for (const [name, transform] of Object.entries(transforms)) {
      expect({ name: transform.name, version: transform.version }).toEqual({
        name,
        version: fixture.versions[name],
      });
    }
  });

  it('have rows and refusals in the shared fixture', () => {
    // A fixture that lost its rows must not pass.
    expect(fixture.rows.length).toBeGreaterThanOrEqual(25);
    expect(fixture.errors.length).toBeGreaterThanOrEqual(8);
  });

  describe.each(fixture.rows)('$why', ({ input, outputs }) => {
    it.each(Object.entries(outputs))('%s', (name, output) => {
      expect(transforms[name]?.apply(input)).toBe(output);
    });
  });

  describe.each(Object.entries(transforms))('%s', (name, transform) => {
    it.each(fixture.errors)('refuses $why', ({ input, message }) => {
      expect(messageOf(() => transform.apply(input as string))).toBe(
        message.replaceAll('{name}', name),
      );
    });

    it('gives the same output for the same text, also when called apart from the object', () => {
      const { apply } = transform;
      expect(apply('Same text.')).toBe(transform.apply('Same text.'));
    });

    it('cannot be changed by a user', () => {
      expect(() => Object.assign(transform, { version: '2' })).toThrow(TypeError);
      expect(transform.version).toBe('1');
    });
  });
});
