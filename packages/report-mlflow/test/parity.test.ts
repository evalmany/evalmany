import { readdirSync, readFileSync } from 'node:fs';
import type { TrialkitEvent } from '@trialkit/core';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { mlflowReporter } from '../src/index.js';
import { fakeMlflow } from './fake-mlflow.js';

// The files in spec/fixtures/mlflow pin what the reporter sends to MLflow. The Python tests read the
// same files, so the two implementations send the same requests. This test runs the events of each
// file through the reporter and compares the requests, so that a change of the reporter that is not
// in the files fails here. See spec/mlflow.md for the file format.

const DIR = new URL('../../../spec/fixtures/mlflow/', import.meta.url);
const SCHEMA_URL = new URL('../../../spec/schemas/events.schema.json', import.meta.url);

type Options = { runName?: string } & ({ experimentId: string } | { experimentName: string });

interface Request {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

interface Fixture {
  description: string;
  options: Options;
  experiments: { id: string; name: string }[];
  events: TrialkitEvent[];
  requests: Request[];
}

const fixtures = readdirSync(DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => ({
    name: file.replace(/\.json$/, ''),
    fixture: JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as Fixture,
  }));

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
const validateEvent = ajv.compile(JSON.parse(readFileSync(SCHEMA_URL, 'utf8')));

/** Replaces each string that is a placeholder, such as `{{mlflowRunId}}`, with the id that the fake gave. */
function fill(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => fill(item, ids));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, ids)]));
  }
  return value;
}

describe('the MLflow fixtures', () => {
  it('are there', () => {
    // A directory without files would pass every test below.
    expect(fixtures.length).toBeGreaterThanOrEqual(9);
  });

  describe.each(fixtures)('$name', ({ fixture }) => {
    it('has the fields of the format, and nothing else', () => {
      expect(Object.keys(fixture)).toEqual([
        'description',
        'options',
        'experiments',
        'events',
        'requests',
      ]);
      expect(fixture.description).not.toBe('');
      expect(fixture.events.length).toBeGreaterThan(0);
      expect(fixture.requests.length).toBeGreaterThan(0);
    });

    it('has events that match the event schema, for one run', () => {
      for (const event of fixture.events) {
        expect(validateEvent(event), ajv.errorsText(validateEvent.errors)).toBe(true);
      }
      expect(new Set(fixture.events.map((event) => event.runId)).size).toBe(1);
      expect(fixture.events[0]?.type).toBe('RunStarted');
      expect(fixture.events.at(-1)?.type).toBe('RunCompleted');
    });

    it('gives the requests of the file when the reporter gets the events', async () => {
      const server = fakeMlflow({ experiments: fixture.experiments });
      const reporter = mlflowReporter({
        host: 'http://mlflow.test',
        ...fixture.options,
        fetch: server.fetch,
      });

      for (const event of fixture.events) await reporter.onEvent(event);

      const [run, ...more] = server.runs;
      expect(run).toBeDefined();
      expect(more).toEqual([]);
      const ids = new Map([['{{mlflowRunId}}', run?.id ?? '']]);
      // The experiment id is in the options, or the reply of the server gives it.
      if (!('experimentId' in fixture.options)) {
        ids.set('{{experimentId}}', run?.experimentId ?? '');
      }
      const sent = server.calls.map(({ method, path, query, body }) => ({
        method,
        path,
        ...(Object.keys(query).length > 0 && { query }),
        ...(body !== undefined && { body }),
      }));

      const expected = fill(fixture.requests, ids);
      expect(sent).toEqual(expected);
      // A placeholder that the fake did not fill would stay in the requests.
      expect(JSON.stringify(expected)).not.toContain('{{');
    });

    it('has a placeholder for each id that the fake server gives, and none for an id in the options', () => {
      const text = JSON.stringify(fixture.requests);
      expect(text).toContain('{{mlflowRunId}}');
      expect(text.includes('{{experimentId}}')).toBe(!('experimentId' in fixture.options));
    });
  });
});
