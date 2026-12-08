import type * as Fs from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { TrialkitEvent } from '../src/index.js';
import { junitFile } from '../src/node/index.js';

const fault = vi.hoisted(() => ({
  kind: '' as '' | 'write' | 'close' | 'winner' | 'cleanup',
  draft: '',
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      return {
        writeFile: async (...writeArgs: Parameters<typeof handle.writeFile>) => {
          if (fault.kind === 'write' || fault.kind === 'cleanup') {
            await handle.write('<?xml');
            throw new Error('injected partial write');
          }
          return handle.writeFile(...writeArgs);
        },
        close: async () => {
          await handle.close();
          if (fault.kind === 'close') throw new Error('injected close');
        },
      };
    },
    link: async (...args: Parameters<typeof real.link>) => {
      if (fault.kind === 'winner')
        await real.writeFile(args[1], 'concurrent winner', { flag: 'wx' });
      return real.link(...args);
    },
    unlink: async (...args: Parameters<typeof real.unlink>) => {
      if (fault.kind === 'cleanup') {
        fault.draft = String(args[0]);
        throw new Error('injected cleanup');
      }
      return real.unlink(...args);
    },
  };
});

const folders: string[] = [];
afterEach(async () => {
  fault.kind = '';
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function events(): Promise<TrialkitEvent[]> {
  return (
    await readFile(
      new URL('../../../spec/fixtures/junit/identities.events.jsonl', import.meta.url),
      'utf8',
    )
  )
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

it.each(['write', 'close'] as const)(
  'leaves no final file after a %s error and permits retry',
  async (kind) => {
    const folder = await mkdtemp(join(tmpdir(), 'trialkit-junit-atomic-'));
    folders.push(folder);
    const path = join(folder, 'report.xml');
    const input = await events();
    const reporter = junitFile({ path });
    fault.kind = kind;
    for (const event of input.slice(0, -1)) await reporter.onEvent(event);
    await expect(reporter.onEvent(input.at(-1) as TrialkitEvent)).rejects.toThrow(
      `injected ${kind === 'write' ? 'partial write' : 'close'}`,
    );
    expect(await readdir(folder)).toEqual([]);
    fault.kind = '';
    for (const event of input) await reporter.onEvent(event);
    expect(await readFile(path, 'utf8')).toContain('</testsuites>');
  },
);

it('leaves no final file or draft after a render error and permits a later run', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-junit-render-'));
  folders.push(folder);
  const path = join(folder, 'report.xml');
  const reporter = junitFile({ path });
  const input = await events();
  for (const event of input.slice(0, -1)) await reporter.onEvent(event);
  const unrenderable = { ...input.at(-1), summary: null } as unknown as TrialkitEvent;
  await expect(reporter.onEvent(unrenderable)).rejects.toThrow(TypeError);
  expect(await readdir(folder)).toEqual([]);
  for (const event of input) await reporter.onEvent(event);
  expect(await readFile(path, 'utf8')).toContain('</testsuites>');
});

it('preserves a concurrent winner and removes the unpublished draft', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-junit-winner-'));
  folders.push(folder);
  const path = join(folder, 'report.xml');
  const reporter = junitFile({ path });
  const input = await events();
  fault.kind = 'winner';
  for (const event of input.slice(0, -1)) await reporter.onEvent(event);
  await expect(reporter.onEvent(input.at(-1) as TrialkitEvent)).rejects.toThrow(/already exists/);
  expect(await readFile(path, 'utf8')).toBe('concurrent winner');
  expect(await readdir(folder)).toEqual(['report.xml']);
});

it('reports a draft that cleanup cannot remove without hiding the write failure', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-junit-cleanup-'));
  folders.push(folder);
  const reporter = junitFile({ path: join(folder, 'report.xml') });
  const input = await events();
  fault.kind = 'cleanup';
  for (const event of input.slice(0, -1)) await reporter.onEvent(event);
  const failed = reporter.onEvent(input.at(-1) as TrialkitEvent);
  await expect(failed).rejects.toThrow(/draft/);
  await expect(failed).rejects.toMatchObject({ cause: { message: 'injected partial write' } });
  expect(fault.draft).not.toBe('');
});
