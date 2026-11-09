import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readYamlCases } from '@trialkit/cases/yaml';
import { afterAll, describe, expect, it } from 'vitest';
import { draftCases } from './src/draft.ts';

const folders: string[] = [];

function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-draft-test-'));
  folders.push(folder);
  return folder;
}

afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('draftCases', () => {
  it('drops the repeat of a seed case and writes the rest as a YAML draft', async () => {
    const { path, result } = await draftCases(newFolder());

    expect(result.discarded).toBe(1);
    expect(result.rows.map(({ input }) => input)).toEqual([
      'My card was declined, but the money left my account.',
      'The export button does nothing on Safari.',
      'Please add a dark mode.',
    ]);
    expect(readYamlCases(path)).toEqual(result.rows);
  });

  it('marks each row as generated, with the model and the seed that made it', async () => {
    const { result } = await draftCases(newFolder());

    for (const row of result.rows) {
      expect(row.id).toMatch(/^generated-[0-9a-f]{64}$/);
      expect(row.tags).toEqual(['generated']);
      expect(row.metadata).toMatchObject({
        generated: true,
        'generation.model': 'fake:drafter',
        'generation.replyModel': 'fake-drafter-1',
        'generation.template': 'cases@1',
        'generation.seed': 7,
      });
    }
  });

  it('never overwrites a draft that exists', async () => {
    const folder = newFolder();
    const { path } = await draftCases(folder);
    const first = readFileSync(path, 'utf8');

    await expect(draftCases(folder)).rejects.toThrow('already exists');

    expect(readFileSync(path, 'utf8')).toBe(first);
    expect(existsSync(join(folder, 'draft.yaml'))).toBe(true);
  });
});
