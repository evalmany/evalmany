import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { studioDraft } from '../src/draft.js';

let dir: string;
let path: string;
const snapshot = () => ({
  config: { prompt: 'draft' },
  cases: [{ id: 'a', input: 'changed', expected: null }],
  selectedIds: ['a'],
  trials: 3,
  labels: { studio: 'true', model: 'fixture' },
  maxErrors: 10,
  runTimeoutMs: 600000,
  file: join(dir, 'results.jsonl'),
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trialkit-studio-draft-'));
  path = join(dir, 'draft.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('studioDraft', () => {
  it('leaves ordinary test runs alone', () => {
    expect(studioDraft(undefined)).toBeUndefined();
  });

  it('normalizes cases and makes spreadable options with no undefined values', () => {
    writeFileSync(path, JSON.stringify(snapshot()));
    const draft = studioDraft<{ prompt: string }, string>(path);
    expect(draft?.config.prompt).toBe('draft');
    expect(draft?.cases).toEqual([{ id: 'a', input: 'changed' }]);
    expect(draft?.options).toMatchObject({
      trials: 3,
      labels: { studio: 'true', model: 'fixture' },
      maxErrors: 10,
      runTimeoutMs: 600000,
    });
    expect(Object.values(draft?.options ?? {}).every((value) => value !== undefined)).toBe(true);
    expect(draft?.options.filter?.({ id: 'a' })).toBe(true);
    expect(draft?.options.filter?.({ id: 'b' })).toBe(false);
    expect(draft?.options.reporters).toHaveLength(1);
    expect(typeof draft?.options.reporters[0]?.onEvent).toBe('function');
    expect(draft?.options).not.toHaveProperty('tokenBudget');
  });

  it('keeps the unselected rows for declaration but filters them by id', () => {
    writeFileSync(
      path,
      JSON.stringify({
        ...snapshot(),
        cases: [
          { id: 'a', input: 'changed' },
          { id: 'b', input: 'other' },
        ],
      }),
    );
    const draft = studioDraft(path);
    expect(draft?.cases).toHaveLength(2);
    expect(draft?.options.filter?.({ id: 'a' })).toBe(true);
    expect(draft?.options.filter?.({ id: 'b' })).toBe(false);
  });

  it('keeps a budget and leaves the case source alone for discovery', () => {
    writeFileSync(
      path,
      JSON.stringify({ ...snapshot(), cases: null, selectedIds: null, tokenBudget: 9 }),
    );
    const draft = studioDraft(path);
    expect(draft?.cases).toBeUndefined();
    expect(draft?.options.tokenBudget).toBe(9);
    expect(draft?.options).not.toHaveProperty('filter');
  });

  it('omits a null optional token budget', () => {
    writeFileSync(path, JSON.stringify({ ...snapshot(), tokenBudget: null }));
    expect(studioDraft(path)?.options).not.toHaveProperty('tokenBudget');
  });

  it('names an unreadable or invalid path without a fallback', () => {
    expect(() => studioDraft(path)).toThrow(path);
    writeFileSync(path, '{');
    expect(() => studioDraft(path)).toThrow(path);
  });

  it('accepts the longest run limit that a timer takes', () => {
    writeFileSync(path, JSON.stringify({ ...snapshot(), runTimeoutMs: 2 ** 31 - 1 }));
    expect(studioDraft(path)?.options.runTimeoutMs).toBe(2 ** 31 - 1);
  });

  it.each([
    { config: [] },
    { cases: [] },
    { selectedIds: ['other'] },
    { selectedIds: [] },
    { trials: 0 },
    { labels: { studio: 'false' } },
    { maxErrors: 0 },
    { runTimeoutMs: 0 },
    { runTimeoutMs: 1.5 },
    { runTimeoutMs: '600000' },
    { runTimeoutMs: 2 ** 31 },
    { tokenBudget: -1 },
    { file: 'relative.jsonl' },
    { typo: true },
  ])('refuses a malformed snapshot %j', (change) => {
    writeFileSync(path, JSON.stringify({ ...snapshot(), ...change }));
    expect(() => studioDraft(path)).toThrow(path);
  });
});
