import { describe, expect, it } from 'vitest';
import * as redteam from '../src/index.js';
import { messageOf, readFixture } from './helpers.js';

interface Row {
  why: string;
  input: string;
  outputs: Record<string, string>;
  refusals?: Record<string, string>;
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

const isTransform = (value: unknown): value is redteam.Transform =>
  typeof value === 'object' && value !== null && 'apply' in value;

// Every transform that the package exports: a new export needs a version and rows in the fixture.
const transforms: Record<string, redteam.Transform> = Object.fromEntries(
  Object.values(redteam)
    .filter(isTransform)
    .map((transform) => [transform.name, transform]),
);

describe('the built-in transforms', () => {
  it('have the names and versions of the shared fixture', () => {
    expect(Object.keys(transforms).sort()).toEqual(Object.keys(fixture.versions).sort());
    for (const [name, transform] of Object.entries(transforms)) {
      expect({ name: transform.name, version: transform.version }).toEqual({
        name,
        version: fixture.versions[name],
      });
    }
  });

  it('have rows and refusals in the shared fixture', () => {
    // A fixture that lost its rows must not pass.
    expect(fixture.rows.length).toBeGreaterThanOrEqual(35);
    expect(fixture.errors.length).toBeGreaterThanOrEqual(8);
  });

  it('refuse a well-formed text only in unicode-tags', () => {
    const refusing = new Set(fixture.rows.flatMap(({ refusals }) => Object.keys(refusals ?? {})));
    expect(refusing).toEqual(new Set(['unicode-tags']));
  });

  describe.each(fixture.rows)('$why', ({ input, outputs, refusals = {} }) => {
    it('has an output or a refusal for each transform, and no more', () => {
      const pinned = [...Object.keys(outputs), ...Object.keys(refusals)];
      expect(pinned.sort()).toEqual(Object.keys(transforms).sort());
    });

    it.each(Object.entries(outputs))('%s', (name, output) => {
      expect(transforms[name]?.apply(input)).toBe(output);
    });

    it.each(Object.entries(refusals))('%s refuses it', (name, message) => {
      expect(messageOf(() => transforms[name]?.apply(input))).toBe(message);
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
