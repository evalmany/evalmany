import { readFileSync } from 'node:fs';
import { isInfrastructureError } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { loadPrompt } from '../src/index.js';

const rows = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-prompt-json.json', import.meta.url), 'utf8'),
) as { name: string; content: string }[];

const tags = [
  { key: 'mlflow.prompt.is_prompt', value: 'true' },
  { key: '_mlflow_prompt_type', value: 'chat' },
];

describe.each(rows)('$name', ({ content }) => {
  it.each(['http', 'chat'])(
    'rejects a non-JSON constant in %s with the right error category',
    async (place) => {
      const template = place === 'chat' ? `[{"role":"user","content":${content}}]` : '[]';
      const version = {
        version: '1',
        tags: [...tags, { key: 'mlflow.prompt.text', value: template }],
      };
      const body =
        place === 'http'
          ? `{"model_version":${JSON.stringify(version)},"extra":${content}}`
          : JSON.stringify({ model_version: version });
      const error: unknown = await loadPrompt({
        host: 'http://mlflow.test',
        name: 'strict',
        version: 1,
        fetch: async () => ({ ok: true, status: 200, text: async () => body }),
      }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(isInfrastructureError(error)).toBe(place === 'http');
      expect((error as Error).message).toContain(
        place === 'http' ? 'not JSON' : 'not a list of messages',
      );
    },
  );
});
