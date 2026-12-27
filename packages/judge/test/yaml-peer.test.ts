import type { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { readPrompt, readTemplate } from '../src/node/yaml.js';

const state = vi.hoisted(() => ({ error: new Error('unset') as Error & { code?: string } }));
vi.mock('../src/node/parser.cjs', () => ({
  requireFromModule: () => {
    throw state.error;
  },
}));
// Vitest aliases the cases parser to source; its .cts resolver is not transformed.
vi.mock('../../cases/src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

describe('optional YAML peer', () => {
  it.each([
    ['readTemplate', readTemplate],
    ['readPrompt', readPrompt],
  ] as const)('%s names the missing peer and installation command', (name, read) => {
    state.error = Object.assign(new Error("Cannot find module '@evalmany/cases/yaml'"), {
      code: 'MODULE_NOT_FOUND',
    });
    expect(() => read('file.yaml')).toThrow(
      `${name}: optional peer "@evalmany/cases/yaml" is required; install it with npm install --save-dev @evalmany/cases yaml`,
    );
  });
  it('does not hide a missing dependency inside the peer', () => {
    state.error = Object.assign(new Error("Cannot find module 'nested'"), {
      code: 'MODULE_NOT_FOUND',
    });
    expect(() => readTemplate('file.yaml')).toThrow(state.error);
  });
});
