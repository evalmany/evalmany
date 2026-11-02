import { expect, it } from 'vitest';
import { PRODUCTION, readConfig } from './src/db.ts';

// The code reads each of these fields, so a row that lacks one is a mistake that the model would
// only show later, as a failed case.
it.each([PRODUCTION, 'candidate'])('has a complete row %s', (name) => {
  expect(readConfig(name)).toEqual({
    model: expect.any(String),
    effort: expect.stringMatching(/^(low|medium|high)$/),
    systemPrompt: expect.any(String),
    firstPrompt: expect.stringContaining('{{ticket}}'),
    responseSchema: expect.any(Object),
  });
});

// A name is user input: a name from the command line must not find a member of `Object.prototype`.
it.each(['missing', 'constructor', '__proto__'])(
  'has no row %s, and says which rows it has',
  (name) => {
    expect(() => readConfig(name)).toThrow(
      `The database has no config "${name}". Its rows: production, candidate.`,
    );
  },
);
