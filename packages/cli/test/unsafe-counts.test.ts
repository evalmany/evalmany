import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { History } from '../src/index.js';
import { UnsafeCount } from '../src/model/counts.js';
import { summarizeHistory } from '../src/model/summary.js';
import { usageText } from '../src/model/usage.js';
import { readHistory } from '../src/read/history.js';
import { renderReport } from '../src/render/report.js';
import { withTempDir } from './helpers.js';

type Json = Record<string, unknown>;

interface CaseSpec {
  id: string;
  outcome?: string;
  passes?: number;
  failures?: number;
  errors?: number;
  trials?: Json[];
}

interface RunSpec {
  id?: string;
  time?: string;
  cases?: CaseSpec[];
  summary?: Json;
}

interface FieldRow {
  name: string;
  line: number;
  set: Record<string, unknown>;
  warnings: string[];
  runs: number;
  expect?: Record<string, unknown>;
}

interface ScenarioRow {
  name: string;
  runs: RunSpec[];
  context: string | null;
  message: string | null;
  expect?: Record<string, unknown>;
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/unsafe-counts.json', import.meta.url), 'utf8'),
) as { base: RunSpec; fields: FieldRow[]; scenarios: ScenarioRow[] };

/** The events of a run, as the fixture describes them. */
function eventsOf({ id = 'r1', time = '2026-11-01T10:00:00.000Z', cases = [], summary }: RunSpec) {
  const event = (type: string, fields: Json): Json => ({
    schemaVersion: 1,
    runId: id,
    time,
    type,
    ...fields,
  });
  return [
    event('RunStarted', {
      evalName: 'e',
      dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: cases.length },
      library: { name: '@evalmany/core', version: '0.1.0' },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: { model: 'm' },
    }),
    ...cases.flatMap(
      ({ id: caseId, outcome = 'pass', passes = 1, failures = 0, errors = 0, trials = [] }) => [
        event('CaseStarted', { caseId, tags: [] }),
        ...trials.flatMap((trial, index) => [
          event('TrialStarted', { caseId, trial: index + 1 }),
          event('TrialCompleted', {
            caseId,
            trial: index + 1,
            outcome: 'pass',
            scores: [],
            durationMs: 1,
            ...trial,
          }),
        ]),
        event('CaseCompleted', { caseId, outcome, passes, failures, errors }),
      ],
    ),
    event('RunCompleted', { summary: summary ?? { ok: true } }),
  ];
}

/** Sets a dotted path of an event. A `{ literal }` value stays a marker until the file is written. */
function setPath(event: Json, path: string, value: unknown, literals: Map<string, string>): void {
  const names = path.split('.');
  const last = names.pop() ?? path;
  let node = event;
  for (const name of names) node = node[name] as Json;
  const literal = (value as { literal?: string } | null)?.literal;
  if (typeof literal === 'string') {
    const marker = `@literal:${literals.size}`;
    literals.set(marker, literal);
    node[last] = marker;
  } else {
    node[last] = value;
  }
}

/** JSON Lines of the events, with each literal marker replaced by the text of its number. */
function jsonLines(events: readonly Json[], literals = new Map<string, string>()): string {
  return events
    .map((event) => {
      let line = JSON.stringify(event);
      for (const [marker, literal] of literals) line = line.replace(`"${marker}"`, literal);
      return line;
    })
    .join('\n');
}

/** The value at a dotted path: a list takes its items by position. */
function valueAt(root: unknown, path: string): unknown {
  return path.split('.').reduce((node, name) => (node as Record<string, unknown>)[name], root);
}

/** What the report does with a history: read it, summarize it by model, and total each series. */
async function report(file: string): Promise<History> {
  const history = await readHistory([file]);
  renderReport(summarizeHistory(history.runs, { by: ['model'] }), 'markdown');
  return history;
}

describe('counts in run files', () => {
  it.each(fixture.fields)('reads $name', async (row) => {
    await withTempDir('evalmany-unsafe-fields-', async (dir) => {
      const file = join(dir, 'run.jsonl');
      const events = eventsOf(structuredClone(fixture.base));
      const literals = new Map<string, string>();
      for (const [path, value] of Object.entries(row.set)) {
        setPath(events[row.line - 1] as Json, path, value, literals);
      }
      await writeFile(file, jsonLines(events, literals));
      const history = await readHistory([file]);
      expect(history.warnings).toEqual(row.warnings.map((text) => text.replaceAll('{file}', file)));
      expect(history.runs).toHaveLength(row.runs);
      for (const [path, value] of Object.entries(row.expect ?? {})) {
        expect(valueAt(history, path)).toStrictEqual(value);
      }
    });
  });
});

it('names the run when its judge-share total is unsafe', async () => {
  await withTempDir('evalmany-unsafe-run-share-', async (dir) => {
    const file = join(dir, 'history.jsonl');
    await writeFile(
      file,
      jsonLines(
        eventsOf({
          summary: { ok: true, usage: { inputTokens: 9007199254740991, outputTokens: 1 } },
        }),
      ),
    );
    const [run] = (await readHistory([file])).runs;
    if (!run) throw new Error('expected the run');
    try {
      usageText(run);
      throw new Error('expected an unsafe count');
    } catch (error) {
      expect(error).toBeInstanceOf(UnsafeCount);
      expect((error as UnsafeCount).context).toBe(`${file}: run r1`);
    }
  });
});

describe('count totals of a history', () => {
  it.each(fixture.scenarios)('adds $name', async (row) => {
    await withTempDir('evalmany-unsafe-totals-', async (dir) => {
      const file = join(dir, 'history.jsonl');
      await writeFile(file, jsonLines(row.runs.flatMap(eventsOf)));
      const outcome = await report(file).catch((failure: unknown) => failure);
      if (row.message === null) {
        expect(outcome).not.toBeInstanceOf(Error);
        for (const [path, value] of Object.entries(row.expect ?? {})) {
          expect(valueAt(outcome, path)).toStrictEqual(value);
        }
        return;
      }
      expect(outcome).toBeInstanceOf(UnsafeCount);
      const { message, context } = outcome as UnsafeCount;
      expect(message).toBe(row.message);
      expect(context).toBe(row.context?.replaceAll('{file}', file));
    });
  });
});
