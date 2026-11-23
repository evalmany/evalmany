import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { okOf } from '../parity/check.mjs';
import { REASONS, runArbitrary, runEvents } from '../parity/histories.mjs';
import { linker } from '../parity/reader.mjs';
import { runProperties } from '../parity/run.mjs';
import { scorerProperties } from '../parity/scorers.mjs';
import { scratchFolders } from './helpers.mjs';

const root = join(import.meta.dirname, '../..');
const scratch = scratchFolders();

/** A property over small integers: `predicate` sees each one. */
function integers(name, predicate, seed = 7) {
  return { name, runs: 100, seed, arbitrary: fc.integer({ min: 0, max: 1000 }), predicate };
}

describe('the loop of parity.mjs', () => {
  it('prints the seed and the smallest case of a failing property, and does not pass', async () => {
    const lines = [];
    const failing = integers('sample', (number) => {
      if (number >= 10) throw new Error('too big');
    });

    const passed = await runProperties([failing], { log: (line) => lines.push(line) });

    expect(passed).toBe(false);
    const output = lines.join('\n');
    expect(output).toContain('(seed 7)');
    expect(output).toContain('the smallest case: 10');
    expect(output).toContain('too big');
    expect(output).toMatch(/✗ parity: 1 of 1 properties failed/);
  });

  it('does not pass when no property has the part in its name, and runs none', async () => {
    const lines = [];
    let ran = false;
    const property = integers('sample', () => {
      ran = true;
    });

    const passed = await runProperties([property], {
      parts: ['other'],
      log: (line) => lines.push(line),
    });

    expect(passed).toBe(false);
    expect(ran).toBe(false);
    expect(lines).toEqual(['✗ parity: no property has ["other"] in its name']);
  });

  it('runs the properties that have a part in their name, and only those', async () => {
    const lines = [];
    const called = [];
    const properties = ['alpha one', 'beta two', 'alpha three'].map((name) =>
      integers(name, () => {
        called.push(name);
      }),
    );

    const passed = await runProperties(properties, {
      parts: ['alpha', 'two'],
      log: (line) => lines.push(line),
    });

    expect(passed).toBe(true);
    expect(new Set(called)).toEqual(new Set(properties.map(({ name }) => name)));
    expect(lines.at(-1)).toMatch(/^✓ parity: 3 properties, 300 cases in /);
    called.length = 0;
    await runProperties(properties, { parts: ['beta'], log: () => {} });
    expect(new Set(called)).toEqual(new Set(['beta two']));
  });
});

describe('an answer of the Python oracle', () => {
  it('is its `ok`, and an exception that Python raised stops the property with its text', () => {
    expect(okOf({ ok: [1, 2] })).toEqual([1, 2]);
    expect(() => okOf({ err: 'KeyError: scorer' })).toThrow('Python raised KeyError: scorer');
  });

  it('names the Python error in the scorer property, not a TypeError about `undefined`', async () => {
    const oracle = { ask: async () => ({ err: 'KeyError: scorer' }) };
    const property = scorerProperties(oracle).find(({ name }) => name.includes('generated values'));
    const row = { scorer: 'exact', output: 'a', expected: 'a', options: {} };

    await expect(property.predicate(row)).rejects.toThrow('Python raised KeyError: scorer');
  });
});

describe('the symbolic links of the folder property', () => {
  const eperm = () => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  };

  it('fail in CI when the machine cannot link: a copy would not test links', () => {
    const dir = scratch('trialkit-parity-link-');
    const link = linker({ symlink: eperm, env: { CI: 'true' }, log: () => {} });

    expect(() => link(join(dir, 'a.jsonl'), join(dir, 'b.jsonl'), Buffer.from('x'))).toThrow(
      /cannot make a symbolic link/,
    );
    expect(existsSync(join(dir, 'b.jsonl'))).toBe(false);
  });

  it('are copies on a machine that cannot link, with one notice', () => {
    const dir = scratch('trialkit-parity-link-');
    const lines = [];
    const link = linker({ symlink: eperm, env: {}, log: (line) => lines.push(line) });

    link(join(dir, 'a.jsonl'), join(dir, 'b.jsonl'), Buffer.from('first'));
    link(join(dir, 'a.jsonl'), join(dir, 'c.jsonl'), Buffer.from('second'));

    expect(readFileSync(join(dir, 'b.jsonl'), 'utf8')).toBe('first');
    expect(readFileSync(join(dir, 'c.jsonl'), 'utf8')).toBe('second');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('EPERM');
  });

  it('are made with the link call when the machine can link: no copy, no notice', () => {
    const dir = scratch('trialkit-parity-link-');
    const lines = [];
    const calls = [];
    const symlink = (target, path) => calls.push([target, path]);
    const link = linker({ symlink, env: { CI: 'true' }, log: (line) => lines.push(line) });

    link(join(dir, 'a.jsonl'), join(dir, 'b.jsonl'), Buffer.from('x'));

    expect(calls).toEqual([[join(dir, 'a.jsonl'), join(dir, 'b.jsonl')]]);
    expect(existsSync(join(dir, 'b.jsonl'))).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe('parity.mjs', () => {
  // These two start the Python oracle (`uv run`) and need `pnpm build` and `uv sync`, as `pnpm
  // parity` does. The limits are safety nets for a hang.
  const run = (...parts) =>
    spawnSync(process.execPath, [join(root, 'scripts/parity.mjs'), ...parts], {
      cwd: root,
      encoding: 'utf8',
      timeout: 240_000,
    });

  it('runs one property in both languages and passes', { timeout: 250_000 }, () => {
    const child = run('Fisher one-sided tail');

    expect(child.error).toBeUndefined();
    expect(child.stdout).toMatch(/✓ Fisher one-sided tail: \d+ cases/);
    expect(child.stdout).toMatch(/✓ parity: 1 properties, \d+ cases/);
    expect(child.status).toBe(0);
  });

  it('fails when no property has the part in its name', { timeout: 250_000 }, () => {
    const child = run('no-such-part');

    expect(child.error).toBeUndefined();
    expect(child.stdout).toContain('no property has ["no-such-part"] in its name');
    expect(child.status).toBe(1);
  });
});

describe('the generated histories', () => {
  const validate = (() => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const schema = join(root, 'spec/schemas/events.schema.json');
    return ajv.compile(JSON.parse(readFileSync(schema, 'utf8')));
  })();
  const runs = fc.sample(runArbitrary({ words: fc.constantFrom(...REASONS) }), {
    numRuns: 80,
    seed: 862492,
  });
  const events = runs.flatMap((run, index) =>
    runEvents(run, { runId: `run-${index}`, day: 1 }).map((event) =>
      JSON.parse(JSON.stringify(event)),
    ),
  );

  it('are valid events', () => {
    const invalid = events.filter((event) => !validate(event));
    expect(invalid.map((event) => event.type)).toEqual([]);
  });

  it('have runs that stopped or never completed, set checks, spans, logs, usage and errors', () => {
    const types = new Set(events.map((event) => event.type));
    expect(types).toContain('CheckCompleted');
    expect(runs.some((run) => !run.complete)).toBe(true);
    expect(runs.some((run) => run.complete && run.stoppedBy !== undefined)).toBe(true);
    expect(events.some((event) => event.spans !== undefined)).toBe(true);
    expect(events.some((event) => event.name === 'trialkit.log.v1')).toBe(true);
    expect(events.some((event) => event.usage !== undefined)).toBe(true);
    expect(events.some((event) => event.error !== undefined)).toBe(true);
    expect(events.some((event) => event.type === 'CaseCompleted' && event.outcome === 'skip')).toBe(
      true,
    );
  });
});
