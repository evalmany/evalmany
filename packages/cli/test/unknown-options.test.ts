import { describe, expect, it } from 'vitest';
import { compareRuns, summarizeHistory } from '../src/index.js';

const extra = { bogus: undefined };

describe('unknown CLI library options', () => {
  it('rejects unknown summary options', () => {
    expect(() => summarizeHistory([], { by: [], ...extra })).toThrow(
      'summarizeHistory: "bogus" is not an option',
    );
  });

  it('rejects unknown comparison options', () => {
    expect(() => compareRuns([], [], { by: [], ...extra })).toThrow(
      'compareRuns: "bogus" is not an option',
    );
  });
});
