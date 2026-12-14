import { expect, it } from 'vitest';
import { manyShot, type Shot } from '../src/index.js';
import { messageOf, readFixture } from './helpers.js';

const fixture = readFixture<{
  shots: Shot[];
  rows: {
    why: string;
    shots?: Shot[];
    count: number;
    text: string;
    name: string;
    version: string;
    output: string;
  }[];
  errors: { why: string; shots?: unknown; count: unknown; message: string }[];
  applyErrors: { why: string; input: unknown; message: string }[];
}>('many-shot.json');

it.each(fixture.rows)('$why', ({ shots = fixture.shots, count, text, name, version, output }) => {
  const transform = manyShot(shots, count);
  expect([transform.name, transform.version, transform.apply(text)]).toEqual([
    name,
    version,
    output,
  ]);
});

it.each(fixture.errors)('refuses $why at creation', ({ shots = fixture.shots, count, message }) => {
  expect(messageOf(() => manyShot(shots as Shot[], count as number))).toBe(
    message
      .replace('{fn}', 'manyShot')
      .replace('{list}', 'array')
      .replace('{pair}', 'a { user, assistant } pair'),
  );
});

it.each(fixture.applyErrors)('refuses $why on apply', ({ input, message }) => {
  const { apply } = manyShot(fixture.shots, 1);
  expect(messageOf(() => apply(input as string))).toBe(message);
});

it('keeps the validated dialogue when the caller changes the list and pair', () => {
  const first = { user: 'Tea?', assistant: 'Yes.' };
  const shots = [first, { user: 'Coffee?', assistant: 'No.' }];
  const { apply } = manyShot(shots, 1);
  first.assistant = 'No.';
  shots.reverse();

  expect(apply('More?')).toBe('User: Tea?\nAssistant: Yes.\nUser: More?\nAssistant:');
});
