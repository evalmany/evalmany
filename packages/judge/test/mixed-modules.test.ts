import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('charges a vision refusal thrown by the other module format', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { defineEval, runEval } from '@trialkit/core';
    import * as esm from '@trialkit/judge/vision';
    const cjs = createRequire(import.meta.url)('@trialkit/judge/vision');
    assert.notEqual(esm.MeteredResponseError, cjs.MeteredResponseError);
    const fixture = JSON.parse(readFileSync(new URL('../../spec/fixtures/image-metrics.json', import.meta.url), 'utf8'));
    const image = { type: 'image', mediaType: fixture.images.red.mediaType, bytes: Buffer.from(fixture.images.red.base64, 'base64') };
    for (const [judgeApi, modelApi] of [[esm, cjs], [cjs, esm]]) {
      const cause = new Error('provider refused the image');
      const refusal = new modelApi.MeteredResponseError(cause, { inputTokens: 7, outputTokens: 3 });
      let calls = 0;
      const judge = judgeApi.imageMetricJudge(judgeApi.imageCoherenceV1, {
        model: { id: 'fake:vision', async generate() { calls++; throw refusal; } },
        evidence: () => ({ parts: [image] }),
      });
      const result = await runEval(defineEval({
        name: 'mixed-module vision', dataset: { cases: [{ id: 'a', input: 'a' }, { id: 'b', input: 'b' }] },
        task: (key) => key, scorers: [judge],
      }), { tokenBudget: 10 });
      assert.equal(calls, 1);
      assert.deepEqual(result.cases.map(({ outcome }) => outcome), ['error', 'skip']);
      assert.equal(result.cases[0].trials[0].errorClass, 'infrastructure');
      assert.deepEqual(result.cases[0].trials[0].scores, []);
      assert.equal(result.summary.stoppedBy, 'tokenBudget');
      assert.deepEqual(result.summary.usage, { inputTokens: 7, outputTokens: 3 });
      assert.equal(result.cases[0].trials[0].error.cause.cause.cause.message, cause.message);
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(child.status, `${child.error ?? ''}${child.stderr}`).toBe(0);
});

it('exposes the embedding subpath in ESM and CommonJS', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import * as esm from '@trialkit/judge/embedding';
    const cjs = createRequire(import.meta.url)('@trialkit/judge/embedding');
    for (const { openaiEmbedding, embeddingSimilarity } of [esm, cjs]) {
      const model = openaiEmbedding({
        baseURL: 'https://example.invalid/v1', model: 'fake', apiKey: 'fake',
        fetch: async () => Response.json({ data: [{ index: 0, embedding: [1] }] }),
      });
      assert.deepEqual(await model.embed(['text']), { vectors: [[1]] });
      assert.equal(embeddingSimilarity({ model, threshold: 1 }).name, 'embeddingSimilarity');
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(child.status, `${child.error ?? ''}${child.stderr}`).toBe(0);
});
