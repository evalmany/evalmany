import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { EvalmanyEvent } from '../src/index.js';
import { junitFile } from '../src/node/index.js';
import { identity } from '../src/node/junit/xml.js';

// The events and the XML of spec/fixtures/junit are the ones that the Python tests read: both
// reporters write the same bytes for the same events.
const FIXTURES = fileURLToPath(new URL('../../../spec/fixtures/junit/', import.meta.url));
const { junit: NAMES } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/reporter-fixtures.json', import.meta.url), 'utf8'),
) as { junit: string[] };

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('the shared JUnit fixtures', () => {
  it.each(['.events.jsonl', '.xml'])('matches the inventory for %s', (suffix) => {
    const names = readdirSync(FIXTURES)
      .filter((file) => file.endsWith(suffix))
      .map((file) => file.slice(0, -suffix.length))
      .sort();
    expect(names).toEqual(NAMES);
  });

  it.each(NAMES)('writes the XML of %s', async (name) => {
    const events: EvalmanyEvent[] = readFileSync(join(FIXTURES, `${name}.events.jsonl`), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
    const folder = mkdtempSync(join(tmpdir(), 'evalmany-junit-fixture-'));
    folders.push(folder);
    const path = join(folder, 'report.xml');
    const reporter = junitFile({ path });
    for (const event of events) await reporter.onEvent(event);
    const bytes = readFileSync(path);
    const xml = bytes.toString('utf8');
    if (name === 'identity-characters') {
      expect(xml).toContain('<testcase classname="e" name="_x0001_x0002_" time="0.000"/>');
      expect(xml).toContain(
        '<testcase classname="e" name="_x005f_x0001_x0002_" time="0.000">\n' +
          '      <failure message="literal prefix failed"/>',
      );
    }
    const identities = [...xml.matchAll(/<testcase classname="([^"]*)" name="([^"]*)"/g)].map(
      ([, classname, caseName]) => JSON.stringify([classname, caseName]),
    );
    expect(new Set(identities).size).toBe(identities.length);
    expect(bytes).toEqual(readFileSync(join(FIXTURES, `${name}.xml`)));
  });

  it.each(['\u0001\u0002', '_x0001_x0002_', '_xAbCd', '_xAbCd_\u0002', 'ordinary _X0001_ text'])(
    'round-trips identity %j with a single decode pass',
    (value) => {
      const decoded = identity(value).replace(/_x([0-9a-fA-F]{4})_/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
      expect(decoded).toBe(value);
    },
  );
});
