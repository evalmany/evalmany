import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TrialkitEvent } from '@trialkit/core';
import { afterAll, describe, expect, it } from 'vitest';
import { junitFile } from '../src/index.js';

// The events and the XML of spec/fixtures/junit are the ones that the Python tests read: both
// reporters write the same bytes for the same events.
const FIXTURES = fileURLToPath(new URL('../../../spec/fixtures/junit/', import.meta.url));
const NAMES = readdirSync(FIXTURES)
  .filter((file) => file.endsWith('.events.jsonl'))
  .map((file) => file.replace(/\.events\.jsonl$/, ''))
  .sort();

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('the shared JUnit fixtures', () => {
  it('names the same fixtures as the Python tests', () => {
    expect(NAMES).toEqual([
      'attributes',
      'causes',
      'characters',
      'identities',
      'identity-characters',
      'label-order',
      'logs',
      'mixed',
      'stopped',
      'times',
      'verdict',
    ]);
    const xml = readdirSync(FIXTURES).filter((file) => file.endsWith('.xml'));
    expect(xml.map((file) => file.replace(/\.xml$/, '')).sort()).toEqual(NAMES);
  });

  it.each(NAMES)('writes the XML of %s', async (name) => {
    const events: TrialkitEvent[] = readFileSync(join(FIXTURES, `${name}.events.jsonl`), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-junit-fixture-'));
    folders.push(folder);
    const path = join(folder, 'report.xml');
    const reporter = junitFile({ path });
    for (const event of events) await reporter.onEvent(event);
    const xml = readFileSync(path, 'utf8');
    const identities = [...xml.matchAll(/<testcase classname="([^"]*)" name="([^"]*)"/g)].map(
      ([, classname, caseName]) => JSON.stringify([classname, caseName]),
    );
    expect(new Set(identities).size).toBe(identities.length);
    expect(xml).toBe(readFileSync(join(FIXTURES, `${name}.xml`), 'utf8'));
  });
});
