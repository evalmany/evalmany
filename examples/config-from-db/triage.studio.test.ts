// The studio file connects the eval to the database. These tests call its functions as the studio's
// child process does, on a copy of `db.json`: a save never writes the committed file, and no call
// leaves this process.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { casesFromRows, runEval } from '@trialkit/core';
import OpenAI from 'openai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clientFor } from './openrouter.ts';
import { CANDIDATE, PRODUCTION, queryTickets, readConfig } from './src/db.ts';
import definition, { createTriageStudio } from './triage.studio.ts';

const COMMITTED = fileURLToPath(new URL('./db.json', import.meta.url));
let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'studio-db-'));
  copyFileSync(COMMITTED, join(folder, 'db.json'));
  vi.stubEnv('DB_FILE', join(folder, 'db.json'));
  vi.stubEnv('TRIALKIT_OFFLINE', '1');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const { config, cases } = definition;
const saveCases = cases?.save;
if (!(cases && saveCases)) throw new Error('The studio file needs cases with a save function.');

/** The cases of the table, as the studio hands them to `save`: checked by `casesFromRows`. */
const loadedCases = async () => casesFromRows(await cases.load(), { source: 'tickets table' });

it('loads the row candidate, and the rows of the table tickets', async () => {
  const candidate = await config.load();

  expect(candidate).toEqual(readConfig(CANDIDATE));
  expect(candidate).not.toEqual(readConfig(PRODUCTION));
  expect(await cases.load()).toEqual((await queryTickets()).rows);
});

it('refuses a real Studio run offline', async () => {
  const candidate = await config.load();
  expect(() => definition.eval(candidate)).toThrow('TRIALKIT_OFFLINE');
});

it('builds the eval from the config that the page sends, and from the table', async () => {
  const requests: unknown[] = [];
  const client = new OpenAI({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: 'reply-1',
        object: 'chat.completion',
        created: 0,
        model: 'some/model',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: '{"category":"billing"}' },
          },
        ],
      });
    },
  });
  const draft = {
    ...(await config.load()),
    effort: 'high' as const,
    systemPrompt: 'Draft prompt.',
  };
  const { revision, rows } = await queryTickets();

  const studio = await createTriageStudio(() => client);
  const result = await runEval({ ...studio.eval(draft), trials: 1 }, { reporters: [] });

  // A request for each ticket, and each one carries the draft, not the saved row.
  expect(requests).toHaveLength(rows.length);
  for (const request of requests) {
    expect(request).toMatchObject({
      reasoning_effort: 'high',
      messages: [{ role: 'system', content: 'Draft prompt.' }, {}],
    });
  }
  expect(result.datasetId).toBe(`tickets-r${revision}`);
});

it('labels a run with the model of the draft and the row that it came from', async () => {
  const draft = { ...(await config.load()), model: 'other/model' };

  expect(definition.runOptions?.(draft)).toMatchObject({
    labels: { model: 'other/model', configName: CANDIDATE },
  });
});

it('refuses to save the row when it changed since it was loaded, and keeps the first save', async () => {
  const loaded = await config.load();
  // Two studios loaded the same row. The first one saves.
  await config.save({ ...loaded, effort: 'high' }, { loaded });

  await expect(
    (async () => config.save({ ...loaded, model: 'other/model' }, { loaded }))(),
  ).rejects.toThrow(
    'The row "candidate" changed since it was loaded, so nothing was saved. Review the reloaded row and diff before saving again.',
  );
  expect(readConfig(CANDIDATE)).toEqual({ ...loaded, effort: 'high' });
});

it('refuses to save the tickets when the table changed since it was loaded, and keeps the first save', async () => {
  const loaded = await loadedCases();
  const rest = loaded.slice(1);
  // Two studios loaded the same table. The first one saves.
  await saveCases(rest, { loaded });

  // `async` turns a throw of a synchronous save into a rejection: the test does not depend on which.
  await expect(
    (async () => saveCases([...rest, { id: 'late', input: 'Hello' }], { loaded }))(),
  ).rejects.toThrow(
    'The table "tickets" changed since it was loaded, so nothing was saved. Review the reloaded table and diff before saving again.',
  );
  expect(await cases.load()).toEqual(rest);
});

// A database returns NULL for a column without a value. `casesFromRows` reads a null field as not
// given, so the studio's copy of the row has no such field. A row that did not change is not a lost
// update: the table is compared with `loaded` in the same form.
it('saves the tickets when a stored row has a null field and no row changed', async () => {
  const file = join(folder, 'db.json');
  const tables = JSON.parse(readFileSync(file, 'utf8'));
  tables.tickets.rows[0].expected = null;
  writeFileSync(file, JSON.stringify(tables));
  const loaded = await loadedCases();
  const next = [...loaded, { id: 'late', input: 'Hello' }];

  await saveCases(next, { loaded });

  expect(await cases.load()).toEqual(next);
});

it('saves the row and the tickets to the database: the next action loads them, and production stays', async () => {
  const before = readFileSync(COMMITTED, 'utf8');
  const production = readConfig(PRODUCTION);
  const { revision } = await queryTickets();
  const loadedConfig = await config.load();
  const loaded = await loadedCases();
  const nextConfig = { ...loadedConfig, effort: 'high' as const };
  const added = {
    id: 'late-refund',
    input: 'My refund is late.',
    expected: 'billing',
    tags: ['plain'],
  };
  const next = [...loaded, added];

  await config.save(nextConfig, { loaded: loadedConfig });
  await saveCases(next, { loaded });

  // The next action is a new child process: it imports the studio file again. A dynamic import,
  // because a static one is evaluated once and this test needs the fresh evaluation.
  vi.resetModules();
  const { createTriageStudio: reload } = await import('./triage.studio.ts');
  const after = await reload(() => clientFor('replay').client);
  expect(await after.config.load()).toEqual(nextConfig);
  expect(casesFromRows(await after.cases?.load(), { source: 'tickets table' })).toEqual(next);
  expect(after.eval(nextConfig).dataset.id).toBe(`tickets-r${revision + 1}`);
  expect(readConfig(PRODUCTION)).toEqual(production);
  // The committed file is not the copy that the tests wrote.
  expect(readFileSync(COMMITTED, 'utf8')).toBe(before);
});
