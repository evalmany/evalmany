import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { infrastructureError, isInfrastructureError } from '../src/errors.js';
import { redactDiagnostic, redactError } from '../src/internal.js';

const { apiKey, spellings, keyLengths, copyPrefixes, maxLinks, urls } = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/model-client-diagnostics.json', import.meta.url),
    'utf8',
  ),
) as {
  apiKey: string;
  spellings: string[];
  keyLengths: { key: string; hidden: boolean }[];
  copyPrefixes: { typescript: string; python: string };
  maxLinks: number;
  urls: { value: string; hides: string[] }[];
};

it.each(spellings)('hides the spelling %s of the key', (spelling) => {
  expect(redactDiagnostic(`before ${spelling} after`, apiKey)).toBe('before [redacted] after');
});

it.each(keyLengths)(
  'hides the key $key only when it is long enough: $hidden',
  ({ key, hidden }) => {
    expect(redactDiagnostic(`id ${key} end`, key)).toBe(
      hidden ? 'id [redacted] end' : `id ${key} end`,
    );
  },
);

it.each(urls)('hides the secrets of the URL %#', ({ value, hides }) => {
  const text = redactDiagnostic(`failed: ${value}`, '');
  for (const secret of hides) expect(text).not.toContain(secret);
  expect(text).toContain('https://');
});

it('does not let the marker join its neighbors into the key', () => {
  expect(redactDiagnostic('a redacted b', 'redacted')).toBe('a … b');
});

it.each([maxLinks, maxLinks + 1])('bounds a clean cause chain of %i links', (length) => {
  let error = new Error('end');
  for (let depth = 1; depth < length; depth++)
    error = new Error(`level ${depth}`, { cause: error });
  const safe = redactError(error, apiKey) as Error;
  if (length === maxLinks) expect(safe).toBe(error);
  let count = 0;
  for (
    let link: Error | undefined = safe;
    link !== undefined;
    link = link.cause as Error | undefined
  )
    count++;
  expect(count).toBe(maxLinks);
});

it('rebuilds a leaking chain from copies that keep the name and show it in the message', () => {
  const original = new RangeError(`leak ${apiKey}`);
  const clean = infrastructureError('fine', { cause: original });
  const safe = redactError(clean, apiKey) as Error;
  expect(safe).not.toBe(clean);
  expect(isInfrastructureError(safe)).toBe(true);
  expect(safe.message).toBe('fine');
  const cause = safe.cause as Error;
  expect(cause).not.toBe(original);
  expect(cause.name).toBe('RangeError');
  expect(cause.message).toBe(`${copyPrefixes.typescript}leak [redacted]`);
  expect(cause.cause).toBeUndefined();
});

it('survives a cause cycle', () => {
  const first = new Error(`leak ${apiKey}`);
  const second = new Error('fine', { cause: first });
  first.cause = second;
  const safe = redactError(first, apiKey) as Error;
  expect(safe.message).toBe('Error: leak [redacted]');
  expect((safe.cause as Error).cause).toBe(safe);
});

it('stops at the link limit when a cause getter keeps making new errors', () => {
  const endless = (): Error =>
    Object.defineProperty(new Error(`leak ${apiKey}`), 'cause', { get: endless });
  let link: Error | undefined = redactError(endless(), apiKey) as Error;
  let count = 0;
  for (; link !== undefined; link = link.cause as Error | undefined) {
    count++;
    expect(link.message).toBe('Error: leak [redacted]');
  }
  expect(count).toBe(maxLinks);
});
