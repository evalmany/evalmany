import { describe, expect, it } from 'vitest';
import { loadPrompt, mlflowReporter } from '../src/index.js';
import { uploadJsonl } from '../src/node/index.js';

const extra = { bogus: undefined };
const fetch = async () => {
  throw new Error('unexpected network request');
};

describe('unknown MLflow options', () => {
  it('rejects an unknown reporter option at creation', () => {
    expect(() => mlflowReporter({ host: 'http://localhost', experimentId: '1', ...extra })).toThrow(
      'mlflowReporter: "bogus" is not an option',
    );
  });

  it('rejects an unknown upload option before reading paths', async () => {
    await expect(
      uploadJsonl([], { host: 'http://localhost', experimentId: '1', ...extra }),
    ).rejects.toThrow('uploadJsonl: "bogus" is not an option');
  });

  it('rejects an unknown prompt option before a request', async () => {
    await expect(
      loadPrompt({ host: 'http://localhost', name: 'p', version: 1, fetch, ...extra }),
    ).rejects.toThrow('loadPrompt: "bogus" is not an option');
  });
});
