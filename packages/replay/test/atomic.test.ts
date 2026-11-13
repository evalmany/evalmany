import type * as Fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { saveCassette } from '../src/node/index.js';

const fault = vi.hoisted(() => ({ write: false, rename: false, cleanup: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof Fs.writeFileSync>) => {
      if (fault.write) {
        fs.writeFileSync(args[0], '[partial', args[2]);
        throw new Error('injected full disk');
      }
      return fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof Fs.renameSync>) => {
      if (fault.rename) throw new Error('injected rename failure');
      return fs.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof Fs.unlinkSync>) => {
      if (fault.cleanup) throw new Error('injected cleanup failure');
      return fs.unlinkSync(...args);
    },
  };
});

const folders: string[] = [];
afterEach(() => {
  fault.write = false;
  fault.rename = false;
  fault.cleanup = false;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function target(): { folder: string; path: string } {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-atomic-cassette-'));
  folders.push(folder);
  const path = join(folder, 'cassette.json');
  saveCassette(path, []);
  return { folder, path };
}

it('keeps the previous cassette and removes a partial temporary write', () => {
  const { folder, path } = target();
  fault.write = true;
  expect(() => saveCassette(path, [])).toThrow('injected full disk');
  expect(readFileSync(path, 'utf8')).toBe('[]\n');
  expect(readdirSync(folder)).toEqual(['cassette.json']);
});

it('keeps the previous cassette when replacement fails', () => {
  const { folder, path } = target();
  fault.rename = true;
  expect(() => saveCassette(path, [])).toThrow('injected rename failure');
  expect(readFileSync(path, 'utf8')).toBe('[]\n');
  expect(readdirSync(folder)).toEqual(['cassette.json']);
});

it('reports a leftover temporary file when cleanup fails', () => {
  const { folder, path } = target();
  fault.write = true;
  fault.cleanup = true;
  let caught: unknown;
  try {
    saveCassette(path, []);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain('temporary cassette');
  expect((caught as Error).cause).toBeInstanceOf(Error);
  expect(((caught as Error).cause as Error).message).toBe('injected full disk');
  const leftover = readdirSync(folder).find((name) => name !== 'cassette.json');
  expect(leftover).toBeDefined();
  expect((caught as Error).message).toContain(join(folder, leftover as string));
  expect(readFileSync(path, 'utf8')).toBe('[]\n');
});
