import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isInfrastructureError } from '@trialkit/core';
import { jsonlFile, readRuns } from '@trialkit/core/node';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { loadPrompt } from '../src/index.js';
import { host, runWith } from './helpers.js';

interface ConfigRow {
  name: string;
  chat?: string;
  text?: string;
  digits?: number;
  depth?: number;
  replaceContent?: number;
  expected?: number;
  error?: string;
}

const fixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-prompt-json.json', import.meta.url), 'utf8'),
) as { nonJson: { name: string; content: string; depth?: number }[]; config: ConfigRow[] };

const tags = [
  { key: 'mlflow.prompt.is_prompt', value: 'true' },
  { key: '_mlflow_prompt_type', value: 'chat' },
];

describe.each(fixtures.nonJson)('$name', ({ content, depth = 0 }) => {
  const raw = `${'['.repeat(depth)}${content}${']'.repeat(depth)}`;
  it.each(['http', 'chat'])(
    'rejects invalid JSON in %s with the right error category',
    async (place) => {
      const template = place === 'chat' ? `[{"role":"user","content":${raw}}]` : '[]';
      const version = {
        version: '1',
        tags: [...tags, { key: 'mlflow.prompt.text', value: template }],
      };
      const body =
        place === 'http'
          ? `{"model_version":${JSON.stringify(version)},"extra":${raw}}`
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

it.each(fixtures.config)('fits the run config: $name', async (row) => {
  const depth = row.depth ?? 0;
  const raw =
    row.chat ??
    (row.digits === undefined
      ? `${'['.repeat(depth)}0${']'.repeat(depth)}`
      : '9'.repeat(row.digits));
  const replacement = row.replaceContent === undefined ? '' : `,"content":${row.replaceContent}`;
  const body = JSON.stringify({
    model_version: {
      version: '1',
      tags: [
        ...(row.text === undefined ? tags : tags.slice(0, 1)),
        {
          key: 'mlflow.prompt.text',
          value: row.text ?? `[{"role":"user","content":${raw}${replacement}}]`,
        },
      ],
    },
  });
  const pending = loadPrompt({
    host,
    name: 'strict',
    version: 1,
    fetch: async () => ({ ok: true, status: 200, text: async () => body }),
  });
  if (row.error !== undefined) {
    const error: unknown = await pending.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(false);
    expect(error instanceof Error ? error.message : undefined).toBe(
      `mlflow: version 1 of "strict" cannot be stored in run config: ${row.error}`,
    );
    return;
  }

  const prompt = await pending;
  const expected = {
    prompt: {
      uri: 'prompts:/strict/1',
      version: 1,
      template: row.text ?? [{ role: 'user', content: row.expected ?? JSON.parse(raw) }],
    },
  };
  expect(prompt).toEqual(expected.prompt);
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-prompt-'));
  try {
    const file = join(dir, 'run.jsonl');
    await runWith(jsonlFile({ path: file }), undefined, { config: { prompt } });
    const files = [];
    for await (const result of readRuns([file])) files.push(result);
    expect(files).toHaveLength(1);
    const [found] = files;
    expect(found?.problems).toEqual([]);
    const started = found?.runs[0]?.events[0];
    const hash = createHash('sha256').update(canonicalJson(expected), 'utf8').digest('hex');
    expect(started).toMatchObject({
      type: 'RunStarted',
      config: expected,
      configHash: `sha256:${hash}`,
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
