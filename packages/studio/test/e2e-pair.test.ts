import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as Evalmany from 'evalmany';
import { readHistory } from 'evalmany';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as SavedRun from '../src/server/saved-run.js';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { poll, removeFolder, studioHarness } from './harness.js';

const historyFailure = vi.hoisted(() => ({
  remaining: 0,
  reads: 0,
  matches: 0,
  directoryReads: 0,
  comparedChecks: undefined as number[] | undefined,
  rotateAfterRead: undefined as string | undefined,
}));
vi.mock('evalmany', async (importOriginal) => {
  const actual = await importOriginal<typeof Evalmany>();
  return {
    ...actual,
    compareRuns: (...args: Parameters<typeof actual.compareRuns>) => {
      historyFailure.comparedChecks = [
        args[0][0]?.checks.length ?? 0,
        args[1][0]?.checks.length ?? 0,
      ];
      return actual.compareRuns(...args);
    },
    readHistory: async (...args: Parameters<typeof actual.readHistory>) => {
      historyFailure.reads++;
      if (args[0].includes(join(folder, 'eval-studio'))) historyFailure.directoryReads++;
      if (historyFailure.remaining > 0 && --historyFailure.remaining === 0) {
        throw new Error('history read failed');
      }
      const history = await actual.readHistory(...args);
      const rotated = historyFailure.rotateAfterRead;
      if (rotated !== undefined && args[0].includes(rotated)) {
        await rename(rotated, `${rotated}.rotated`);
        historyFailure.rotateAfterRead = undefined;
      }
      return history;
    },
  };
});

vi.mock('../src/server/saved-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SavedRun>();
  return {
    ...actual,
    findReusableSavedRun: (...args: Parameters<typeof actual.findReusableSavedRun>) => {
      historyFailure.matches++;
      return actual.findReusableSavedRun(...args);
    },
  };
});

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('./fixtures/pair.studio.ts', import.meta.url));
const STORE_ENV = 'EVALMANY_STUDIO_TEST_STORE';
interface Store {
  config: { prompt: string; mode: string };
  cases: { id: string; input: string; expected?: string; tags?: string[] }[];
  calls?: { prompt: string; input: unknown }[];
}
let folder: string;
let originalCwd: string;
let originalStore: string | undefined;
let studio: StudioServer;

beforeEach(async () => {
  originalCwd = process.cwd();
  originalStore = process.env[STORE_ENV];
  folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-pair-'));
  await writeStore({
    config: { prompt: 'saved', mode: 'normal' },
    cases: [
      { id: 'a', input: 'one', tags: ['regression'] },
      { id: 'b', input: 'two' },
    ],
  });
  process.env[STORE_ENV] = join(folder, 'store.json');
  process.execArgv.push('--import', loader);
  process.chdir(folder);
  studio = await startStudio(fixture);
  expect(await studio.initialLoad).toBeUndefined();
});

afterEach(async () => {
  historyFailure.remaining = 0;
  historyFailure.reads = 0;
  historyFailure.matches = 0;
  historyFailure.directoryReads = 0;
  historyFailure.comparedChecks = undefined;
  historyFailure.rotateAfterRead = undefined;
  await studio.close();
  process.chdir(originalCwd);
  process.execArgv.splice(-2);
  if (originalStore === undefined) delete process.env[STORE_ENV];
  else process.env[STORE_ENV] = originalStore;
  await removeFolder(folder);
});

async function writeStore(store: Store): Promise<void> {
  await writeFile(join(folder, 'store.json'), JSON.stringify(store));
}
async function readStore(): Promise<Store> {
  return poll(
    async () => JSON.parse(await readFile(join(folder, 'store.json'), 'utf8')) as Store,
    () => true,
  );
}
const { get, post, until, finish } = studioHarness(() => studio);
function form(mode = 'normal', input = 'one'): URLSearchParams {
  const result = new URLSearchParams({
    'config.0': 'candidate',
    'config.1': mode,
    'case.0.id': 'a',
    'case.0.input': input,
    'case.0.expected': '',
    'case.0.tags': '["regression"]',
    'case.1.id': 'b',
    'case.1.input': 'two',
    'case.1.expected': '',
    'case.1.tags': '',
    trials: '1',
  });
  result.append('selected', '0');
  result.append('selected', '1');
  return result;
}
async function pair(body: URLSearchParams): Promise<string> {
  expect((await post('/run-pair', body)).status).toBe(200);
  return finish();
}

function trajectoryLink(grid: string, side: 'saved' | 'draft'): string {
  const escaped = new RegExp(`hx-get="(\\/trajectory\\?side=${side}[^"]+)"`).exec(grid)?.[1];
  if (!escaped) throw new Error('Missing trajectory link');
  return escaped.replaceAll('&amp;', '&');
}

it('keeps the run in the server history when the studio file changes directory', async () => {
  await studio.close();
  await mkdir(join(folder, 'child-cwd'));
  studio = await startStudio(fileURLToPath(new URL('./fixtures/chdir.studio.ts', import.meta.url)));
  await until('/workspace', 'name="config.1"');
  expect((await post('/run', form())).status).toBe(200);
  expect(await finish()).toContain('Run completed.');
  expect((await readHistory([join(folder, 'eval-studio')])).runs).toHaveLength(1);
});
it('warms history at startup and matches candidates only for an actual comparison', async () => {
  expect(historyFailure.directoryReads).toBe(1);
  expect(historyFailure.matches).toBe(0);
  const before = historyFailure.reads;
  const body = form();
  body.set('config.0', 'another candidate');
  expect((await post('/draft', body)).status).toBe(200);
  expect((await post('/reset', body)).status).toBe(200);
  expect(historyFailure.reads).toBe(before);
  expect(historyFailure.matches).toBe(0);
  expect(await pair(body)).toContain('Comparison completed.');
  expect(historyFailure.matches).toBe(1);
  expect(historyFailure.directoryReads).toBe(1);
});

it('does not estimate the draft from a saved policy with fewer retries', async () => {
  const body = form('draft-retries');
  body.set('selected', '0');
  const estimate = await (await post('/draft', body)).text();
  expect(estimate).toContain('At most 1 trial attempt if run with the loaded saved settings.');
  expect(estimate).toContain('Draft attempts are unknown until the draft policy is resolved.');
  expect((await post('/run', body)).status).toBe(200);
  await finish();
  const {
    runs: [run],
  } = await readHistory([join(folder, 'eval-studio')]);
  expect(run?.policy.errorRetries).toBe(2);
  if (!run) throw new Error('Draft did not record a run');
  const outcomes = (await readFile(run.file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; outcome: string })
    .filter(({ type }) => type === 'TrialCompleted')
    .map(({ outcome }) => outcome);
  expect(outcomes).toEqual(['error', 'error', 'pass']);
});

it('reruns saved config after resetting an edited expected value', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'expected';
  const first = store.cases[0];
  if (!first) throw new Error('Missing case');
  first.expected = 'saved:one';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'name="config.1"');
  const edited = form('expected');
  edited.set('case.0.expected', 'wrong');
  await pair(edited);
  expect((await readStore()).calls).toHaveLength(4);
  expect((await post('/reset', edited)).status).toBe(200);
  const reset = form('expected');
  reset.set('case.0.expected', 'saved:one');
  const result = await pair(reset);
  expect(result).toContain('Saved config: ran now');
  expect(result).toContain('a: pass → fail');
  expect((await readStore()).calls).toHaveLength(8);
});

it('runs the same edited rows on saved then draft, compares those runs and saves the draft', async () => {
  expect(await get('/workspace')).toContain(
    'At most 2 trial attempts if run with the loaded saved settings.',
  );
  const body = form('normal', 'edited');
  const result = await pair(body);
  expect(result).toContain('Compared 2 of 2 cases');
  expect(result).toContain('No gate verdict');
  expect(result).toContain('saved:edited');
  expect(result).toContain('candidate:edited');
  expect(result).toContain('a: pass');
  const store = await readStore();
  expect(store.calls).toEqual([
    { prompt: 'saved', input: 'edited' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'edited' },
    { prompt: 'candidate', input: 'two' },
  ]);
  const history = await readHistory([join(folder, 'eval-studio')]);
  expect(history.runs).toHaveLength(2);
  const saved = history.runs.find((run) => run.config?.['prompt'] === 'saved');
  const draft = history.runs.find((run) => run.config?.['prompt'] === 'candidate');
  expect(saved?.runId).not.toBe(draft?.runId);
  expect(saved?.dataset.hash).toBe(draft?.dataset.hash);
  const historyReadsBeforeSave = historyFailure.directoryReads;
  expect((await post('/save', body)).status).toBe(200);
  await poll(
    readStore,
    (after) => after.config.prompt === 'candidate' && after.cases[0]?.input === 'edited',
  );
  const afterSave = await finish();
  expect(historyFailure.directoryReads).toBe(historyReadsBeforeSave + 1);
  expect(afterSave).toContain('No gate verdict');
  expect(afterSave).toContain('a: pass → fail');
});

it.each(['/run', '/run-pair'])('refuses Save after %s recorded another config', async (path) => {
  const body = form('normalize-candidate', 'edited');
  expect((await post(path, body)).status).toBe(200);
  const finished = await finish();
  expect(finished).toContain('saved:edited');
  expect(finished).not.toContain('candidate:edited');
  const { runs } = await readHistory([join(folder, 'eval-studio')]);
  const recorded = runs.find((run) => run.config?.['mode'] === 'normalize-candidate');
  expect(recorded?.config).toEqual({ prompt: 'saved', mode: 'normalize-candidate' });
  expect(recorded?.cases.map((row) => row.outcome)).toEqual(['pass', 'pass']);

  expect((await post('/save', body)).status).toBe(200);
  await finish();
  const store = await readStore();
  expect(store.config).toEqual({ prompt: 'saved', mode: 'normal' });
  expect(store.cases[0]?.input).toBe('one');
  expect(finished).toContain('Recorded config does not match the requested config');
});

it.each(['normalize-loaded-eval', 'normalize-loaded-options'])(
  'keeps the original store snapshot when %s changes the working config',
  async (mode) => {
    const store = await readStore();
    await studio.close();
    store.config = { prompt: ' saved ', mode };
    await writeStore(store);
    studio = await startStudio(fixture);
    const loaded = await until('/workspace', `value="${mode}"`);
    expect.soft(loaded).toContain('value=" saved "');

    const body = form(mode);
    const finished = await pair(body);
    expect.soft(finished).toContain('Comparison unavailable.');
    expect.soft(finished).toContain('Recorded config does not match the requested config');
    expect.soft(finished).not.toContain('Comparison completed.');
    const { runs } = await readHistory([join(folder, 'eval-studio')]);
    expect
      .soft(runs.map((run) => run.config?.['prompt']).toSorted())
      .toEqual(['candidate', 'saved']);
    expect.soft((await readStore()).config).toEqual(store.config);

    expect((await post('/save', body)).status).toBe(200);
    expect.soft(await finish()).toContain('Saved.');
    expect((await readStore()).config).toEqual({ prompt: 'candidate', mode });
  },
);

it('keeps Stop and polling available without rereading history during a pair', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'hang-saved';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="hang-saved"');
  historyFailure.remaining = 1;
  const response = await post('/run-pair', form('hang-saved'));
  expect(response.status).toBe(200);
  const initial = await response.text();
  expect(initial).not.toContain('history read failed');
  expect(historyFailure.remaining).toBe(1);
  expect(initial).toContain('hx-trigger="every 1s"');
  expect(initial).toContain('hx-post="/stop" hx-swap="none" hx-sync="this:drop">Stop');
  expect((await post('/stop')).status).toBe(200);
  expect(await finish()).toContain('Run stopped.');
});

it('reruns the saved side and its set checks when the selected dataset shrinks', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'checks';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="checks"');
  const full = await pair(form('checks'));
  expect(full).toContain('set checks changed to fail: all');
  expect(historyFailure.comparedChecks).toEqual([1, 1]);
  await studio.close();
  const reduced = await readStore();
  reduced.cases = reduced.cases.slice(0, 1);
  await writeStore(reduced);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="checks"');
  const body = form('checks');
  body.delete('selected');
  body.append('selected', '0');
  const result = await pair(body);
  expect(result).toContain('Saved config: ran now');
  expect(result).toContain('Compared 1 of 1 cases');
  expect(result).toContain('Gate failed: quality regression.');
  expect(historyFailure.comparedChecks).toEqual([1, 1]);
  expect(result).toContain('Case pass rate:');
  expect(result).toContain('a: pass → fail');
  expect(result).toContain('set checks changed');
});

it('reruns the saved side when a scorer version changes after load', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'versioned';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="versioned"');
  await pair(form('versioned'));
  expect((await readStore()).calls).toHaveLength(4);
  await writeFile(join(folder, 'scorer-v2'), 'changed');
  const next = await pair(form('versioned'));
  expect(next).toContain('Saved config: ran now');
  expect((await readStore()).calls).toHaveLength(8);
});

it('reuses a clean saved run, including its trials and report, for a later matching selection', async () => {
  const first = await pair(form());
  expect(first).toContain('Saved config: ran now');
  expect((await readStore()).calls).toHaveLength(4);
  await studio.close();
  studio = await startStudio(fixture);
  const loaded = await until('/workspace', 'name="config.1"');
  expect(loaded).toContain('At most 2 trial attempts if run with the loaded saved settings.');

  const reused = await pair(form());
  expect(reused).toContain('Saved config: reused the run from');
  expect(reused).toContain('Compared 2 of 2 cases');
  expect(reused).toContain('saved:one');
  expect(reused).toContain('candidate:one');
  expect((await readStore()).calls).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
  ]);
  expect((await readHistory([join(folder, 'eval-studio')])).runs).toHaveLength(3);
  expect(await get(trajectoryLink(reused, 'saved'))).toContain('step 0');
  const link = await get('/report-link?side=saved');
  const report = /href="(\/report\/[a-f0-9]{64})"/.exec(link)?.[1];
  if (!report) throw new Error('Missing saved report link');
  expect(await (await fetch(`${studio.address}${report}`)).text()).toContain('saved:one');

  const subset = form();
  subset.delete('selected');
  subset.append('selected', '1');
  subset.set('trials', '2');
  expect(await (await post('/draft', subset)).text()).toContain(
    'At most 2 trial attempts if run with the loaded saved settings.',
  );
  subset.set('trials', '1');
  const estimate = await (await post('/draft', subset)).text();
  expect(estimate).toContain('At most 1 trial attempt if run with the loaded saved settings.');
  const partial = await pair(subset);
  expect(partial).toContain('Saved config: ran now');
  expect(partial).toContain('Compared 1 of 2 cases');
  expect(partial).toContain('saved:two');
  expect(partial).not.toContain('saved:one');
  expect(partial).not.toContain('candidate:one');
  expect((await readStore()).calls?.at(-1)).toEqual({ prompt: 'candidate', input: 'two' });
  expect((await readStore()).calls).toHaveLength(8);
});

it('runs the saved side when history rotates before its trial details are read', async () => {
  await pair(form());
  const { runs } = await readHistory([join(folder, 'eval-studio')]);
  const saved = runs.find((run) => run.config?.['prompt'] === 'saved');
  if (!saved) throw new Error('missing saved fixture run');
  historyFailure.rotateAfterRead = saved.file;

  const next = await pair(form());
  expect(historyFailure.rotateAfterRead).toBeUndefined();
  expect(next).toContain('Saved config: ran now');
  expect(next).toContain('Compared 2 of 2 cases');
  expect(next).toContain('saved:one');
  expect(next).toContain('candidate:one');
  expect((await readStore()).calls?.slice(4)).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
  ]);
});

it('reuses a saved run without showing malformed optional trial evidence', async () => {
  await pair(form());
  expect((await readStore()).calls).toHaveLength(4);
  await studio.close();
  const { runs } = await readHistory([join(folder, 'eval-studio')]);
  const saved = runs.find((run) => run.config?.['prompt'] === 'saved');
  if (!saved) throw new Error('missing saved fixture run');
  const lines = (await readFile(saved.file, 'utf8')).trimEnd().split('\n');
  const damaged = lines.map((line) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    if (event['caseId'] !== 'a') return line;
    if (event['type'] === 'TrialCompleted')
      return JSON.stringify({ ...event, spans: [{ name: 'bad-span' }] });
    if (event['type'] === 'AttachmentAdded' && event['name'] === 'run')
      return JSON.stringify({ ...event, value: { output: 'bad-output' } });
    return line;
  });
  await writeFile(saved.file, `${damaged.join('\n')}\n`);
  studio = await startStudio(fixture);
  const loaded = await until('/workspace', 'name="config.1"');
  expect(loaded).toContain('At most 2 trial attempts if run with the loaded saved settings.');

  const reused = await pair(form());
  expect(reused).toContain('Saved config: reused the run from');
  expect(reused).toContain('Compared 2 of 2 cases');
  expect(reused).not.toContain('bad-output');
  expect(reused).not.toContain('bad-span');
  expect(reused).toContain('saved:two');
  expect(reused).toContain('candidate:one');
  expect((await readStore()).calls?.slice(4)).toEqual([
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
  ]);
});

it('rechecks saved labels before reusing a baseline after a model revision change', async () => {
  await pair(form());
  await writeFile(join(folder, 'model-v2'), '');
  const next = await pair(form());
  expect(next).toContain('Saved config: ran now');
  expect(next).not.toContain('Saved config: reused');
  expect((await readStore()).calls).toHaveLength(8);
});

it('refuses to save a changed row that the completed draft run did not exercise', async () => {
  const body = form();
  body.set('config.0', 'saved');
  body.set('case.1.input', 'changed but never run');
  body.delete('selected');
  body.append('selected', '0');
  expect((await post('/run', body)).status).toBe(200);
  const completed = await finish();
  expect(completed).toContain('Run changed cases before saving: b');
  expect((await readStore()).calls).toEqual([{ prompt: 'saved', input: 'one' }]);
  await post('/save', body);
  expect((await readStore()).cases[1]?.input).toBe('two');
  body.delete('selected');
  body.append('selected', '1');
  await post('/run', body);
  await finish();
  await post('/save', body);
  await until('/grid', 'Saved.');
  expect((await readStore()).cases[1]?.input).toBe('changed but never run');
});

it.each([false, true])(
  'allows subset-assessed config saves with explicit deletion=%s',
  async (deletion) => {
    const body = form();
    body.delete('selected');
    body.append('selected', '0');
    if (deletion) {
      body.set('remove', '1');
      await post('/case/remove', body);
      body.delete('remove');
    }
    await post('/run', body);
    await finish();
    await post('/save', body);
    await until('/grid', 'Saved.');
    const stored = await readStore();
    expect(stored.config.prompt).toBe('candidate');
    expect(stored.cases).toHaveLength(deletion ? 1 : 2);
  },
);

it.each(['line\nbreak', 'line\r\nbreak'])(
  'preserves the accepted id %j through an unrelated browser form edit and Save',
  async (id) => {
    await studio.close();
    await writeStore({
      config: { prompt: 'saved', mode: 'normal' },
      cases: [
        { id, input: 'one' },
        { id: 'linebreak', input: 'two' },
      ],
    });
    studio = await startStudio(fixture);
    await studio.initialLoad;
    const dom = new JSDOM(await get('/workspace'));
    const editor = dom.window.document.querySelector<HTMLFormElement>('#editor');
    if (!editor) throw new Error('Missing editor');
    const body = new URLSearchParams();
    new dom.window.FormData(editor).forEach((value, key) => {
      body.append(key, String(value));
    });
    body.delete('version');
    dom.window.close();
    body.set('config.0', 'candidate');
    expect(await (await post('/draft', body)).text()).not.toContain('class="error"');
    await post('/run', body);
    await finish();
    await post('/save', body);
    await until('/grid', 'Saved.');
    expect((await readStore()).cases.map((row) => row.id)).toEqual([id, 'linebreak']);
  },
);

it('runs a fresh saved side when the selection or a selected case changes', async () => {
  await pair(form());
  const editUnselected = form('normal', 'changed');
  editUnselected.delete('selected');
  editUnselected.append('selected', '1');
  const reused = await pair(editUnselected);
  expect(reused).toContain('Saved config: ran now');
  expect((await readStore()).calls).toHaveLength(6);

  const editSelected = form('normal', 'changed');
  const update = await post('/draft', editSelected);
  expect(await update.text()).toContain(
    'At most 2 trial attempts if run with the loaded saved settings.',
  );
  const fresh = await pair(editSelected);
  expect(fresh).toContain('Saved config: ran now');
  expect(fresh).toContain('Compared 2 of 2 cases');
  expect(fresh).toContain('No gate verdict');
  expect((await readStore()).calls?.slice(-4)).toEqual([
    { prompt: 'saved', input: 'changed' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'changed' },
    { prompt: 'candidate', input: 'two' },
  ]);
});

it('runs the saved config on a new selected case even when a saved run exists', async () => {
  await pair(form());
  expect((await post('/case/add', form())).status).toBe(200);
  const added = form();
  added.set('case.2.id', 'case-3');
  added.set('case.2.input', 'null');
  added.set('case.2.expected', '');
  added.set('case.2.tags', '');
  added.delete('selected');
  added.append('selected', '2');
  const result = await pair(added);
  expect(result).toContain('Saved config: ran now');
  expect(result).toContain('Compared 1 of 3 cases');
  expect((await readStore()).calls?.slice(-2)).toEqual([
    { prompt: 'saved', input: null },
    { prompt: 'candidate', input: null },
  ]);
});

it('runs only your changes when no comparison is requested, even with a reusable saved run', async () => {
  await pair(form());
  expect((await post('/run', form())).status).toBe(200);
  const result = await finish();
  expect(result).toContain('candidate:one');
  expect(result).toContain('No comparison was asked for.');
  expect(result).not.toContain('Compared 2 of 2 cases');
  expect(result).not.toContain('Saved config: reused');
  expect((await readStore()).calls?.slice(-2)).toEqual([
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
  ]);
  expect((await readStore()).calls).toHaveLength(6);
});

it('resets edits sent directly by the reset click before a form update', async () => {
  const unsent = form('normal', 'unsent edit');
  unsent.delete('selected');
  unsent.append('selected', '1');
  const reset = await (await post('/reset', unsent)).text();
  expect(reset).toContain('Same as saved');
  expect(reset).toContain('name="config.0" value="saved"');
  expect(reset).not.toContain('unsent edit');
  expect(reset).not.toMatch(/name="selected" value="0"[^>]*\bchecked\b/);
  expect(reset).toMatch(/name="selected" value="1"[^>]*\bchecked\b/);
});

it('resets invalid edits and removed or added rows, preserving selected ids that still exist', async () => {
  const remove = form();
  remove.delete('selected');
  remove.append('selected', '1');
  remove.set('remove', '0');
  expect((await post('/case/remove', remove)).status).toBe(200);
  const remaining = new URLSearchParams({
    'config.0': 'changed',
    'config.1': 'normal',
    'case.0.id': 'b',
    'case.0.input': 'edited',
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '2',
  });
  expect((await post('/case/add', remaining)).status).toBe(200);
  remaining.set('case.1.id', 'case-2');
  remaining.set('case.1.input', 'null');
  remaining.set('case.1.expected', '');
  remaining.set('case.1.tags', '');
  remaining.set('case.0.tags', '[');
  remaining.append('selected', '1');
  expect(await (await post('/draft', remaining)).text()).toContain('class="error"');

  const reset = await (await post('/reset', remaining)).text();
  expect(reset).toContain('Reset to saved.');
  expect(reset).toContain('Same as saved');
  expect(reset).toContain('name="config.0" value="saved"');
  expect(reset).not.toContain('case-2');
  expect(reset).not.toContain('class="error"');
  expect(reset).toMatch(/name="selected" value="0"[^>]*>/);
  expect(reset).not.toMatch(/name="selected" value="0"[^>]*\bchecked\b/);
  expect(reset).toMatch(/name="selected" value="1"[^>]*\bchecked\b/);
  expect(reset).toContain('name="trials" min="1" step="1" value="2"');
  const restored = JSDOM.fragment(reset);
  expect(restored.querySelector<HTMLTextAreaElement>('[name="case.0.id"]')?.value).toBe('a');
  expect(restored.querySelector<HTMLTextAreaElement>('[name="case.1.id"]')?.value).toBe('b');
  expect(reset).toContain('two');
});

it('stops a reused comparison during your changes without starting another saved child', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'hang-candidate';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="hang-candidate"');
  const saved = form('hang-candidate');
  saved.set('config.0', 'saved');
  expect((await post('/run', saved)).status).toBe(200);
  await finish();
  expect((await readStore()).calls).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'saved', input: 'two' },
  ]);

  const response = await post('/run-pair', form('hang-candidate'));
  expect(response.status).toBe(200);
  const initial = await response.text();
  expect(initial).toContain('Running your changes…');
  expect(initial).toContain('Saved config: reused the run from');
  expect(initial).not.toContain('Running the saved config (1 of 2)…');
  await poll(readStore, (value) => (value.calls?.length ?? 0) >= 3);
  const phase = await get('/grid?busy=pair-saved');
  expect(phase).toContain('id="status" hx-swap-oob="innerHTML"');
  expect(phase).toContain('Running your changes…');
  expect(phase).toContain('Saved config: reused the run from');
  expect(await get('/grid?busy=pair-draft')).not.toContain('id="status"');
  expect((await post('/reset', form('hang-candidate'))).status).toBe(400);
  expect((await post('/stop')).status).toBe(200);
  const stopped = await finish();
  expect(stopped).toContain('Run stopped.');
  expect(stopped).not.toContain('Compared 2 of 2 cases');
  expect((await readStore()).calls).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'one' },
  ]);
});

it('keeps flips and rates but no verdict for a partial selection', async () => {
  const body = form();
  body.delete('selected');
  body.append('selected', '0');
  const result = await pair(body);
  expect(result).toContain('Compared 1 of 2 cases');
  expect(result).toContain('No gate verdict');
  expect(result).toContain('a: pass');
  expect((await readStore()).calls).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'candidate', input: 'one' },
  ]);
});

it('withholds the verdict when a loaded case was removed, even if all remaining rows ran', async () => {
  const remove = form();
  remove.set('remove', '1');
  expect((await post('/case/remove', remove)).status).toBe(200);
  const remaining = form();
  remaining.delete('selected');
  remaining.append('selected', '0');
  const result = await pair(remaining);
  expect(result).toContain('Compared 1 of 1 cases');
  expect(result).toContain('No gate verdict');
  expect(result).toContain('a: pass → fail');
});

it('freezes both sides while the page changes and refuses to save the newer draft', async () => {
  const store = await readStore();
  await studio.close();
  store.config.mode = 'gate-saved';
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', 'value="gate-saved"');
  const original = form('gate-saved');
  expect((await post('/run-pair', original)).status).toBe(200);
  await poll(readStore, (value) => (value.calls?.length ?? 0) >= 1);
  const newer = form('gate-saved', 'edited while running');
  newer.set('config.0', 'newer draft');
  newer.set('trials', '2');
  newer.delete('selected');
  newer.append('selected', '1');
  expect((await post('/draft', newer)).status).toBe(200);
  await writeFile(join(folder, 'release'), 'release');
  const result = await finish();
  expect(result).toContain('candidate:one');
  expect(result).toContain('Compared 2 of 2 cases');
  expect((await readStore()).calls).toEqual([
    { prompt: 'saved', input: 'one' },
    { prompt: 'saved', input: 'two' },
    { prompt: 'candidate', input: 'one' },
    { prompt: 'candidate', input: 'two' },
  ]);
  const save = await post('/save', newer);
  expect(await save.text()).toContain('Complete a run of your current changes before saving');
  expect((await readStore()).config.prompt).toBe('saved');
});

it('serves authenticated trajectory pages and separate one-use reports for both sides', async () => {
  const result = await pair(form());
  expect(result).toContain('Gate failed: quality regression.');
  expect(result).toContain('a: pass → fail');
  expect(result).not.toContain('No gate verdict');
  const savedLink = new URL(trajectoryLink(result, 'saved'), studio.address);
  savedLink.searchParams.set('from', '16');
  const path = `${savedLink.pathname}${savedLink.search}`;
  expect((await fetch(`${studio.address}${path}&token=${studio.token}`)).status).toBe(403);
  const panel = await get(path);
  expect(panel).toContain('step 16');
  expect(panel).toContain('&lt;script&gt;');
  expect(panel).not.toContain('<script>');
  expect(panel).not.toContain('step 0');
  expect(Buffer.byteLength(panel)).toBeLessThanOrEqual(64 * 1024);
  const first = await get(trajectoryLink(result, 'draft'));
  expect(first).toContain('step 0');
  expect(first).not.toContain('step 16');
  const invalid = await fetch(
    `${studio.address}/trajectory?side=draft&run=r&case=0&trial=-1&from=0`,
    {
      headers: { 'X-Studio-Token': studio.token },
    },
  );
  expect(invalid.status).toBe(400);
  for (const [side, output] of [
    ['saved', 'saved:one'],
    ['draft', 'candidate:one'],
  ]) {
    const link = await get(`/report-link?side=${side}`);
    const report = /href="(\/report\/[a-f0-9]{64})"/.exec(link)?.[1];
    if (!report) throw new Error('Missing report link');
    const response = await fetch(`${studio.address}${report}`);
    expect(await response.text()).toContain(output);
    expect((await fetch(`${studio.address}${report}`)).status).toBe(403);
  }
});

it('bounds unopened one-use report links', async () => {
  await pair(form());
  const links: string[] = [];
  for (let index = 0; index < 33; index++) {
    const fragment = await get('/report-link?side=draft');
    const link = /href="(\/report\/[a-f0-9]{64})"/.exec(fragment)?.[1];
    if (!link) throw new Error('Missing report link');
    links.push(link);
  }
  expect((await fetch(`${studio.address}${links[0]}`)).status).toBe(403);
  expect((await fetch(`${studio.address}${links.at(-1)}`)).status).toBe(200);
});

it('refuses a trajectory link after a different run replaces the displayed case', async () => {
  const grid = await pair(form());
  const link = trajectoryLink(grid, 'draft');
  expect(await get(link)).toContain('step 0');

  const next = form();
  next.delete('selected');
  next.append('selected', '1');
  await pair(next);
  const stale = await get(link);
  expect(stale).toContain('This run is no longer shown; reopen the steps');
  expect(stale).not.toContain('step 0');
});

it('pages trajectories for a 70,000-character case id with bounded URLs and responses', async () => {
  const id = 'x'.repeat(70_000);
  await studio.close();
  await writeStore({ config: { prompt: 'saved', mode: 'normal' }, cases: [{ id, input: 'one' }] });
  studio = await startStudio(fixture);
  await until('/workspace', 'name="config.1"');
  const body = new URLSearchParams({
    'config.0': 'candidate',
    'config.1': 'normal',
    'case.0.id': id,
    'case.0.input': 'one',
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '1',
  });
  const grid = await pair(body);
  const link = trajectoryLink(grid, 'saved');
  const url = new URL(link, studio.address);
  expect(url.searchParams.get('case')).toBe('0');
  expect(url.searchParams.get('run')).toBeTruthy();
  expect(link.length).toBeLessThan(256);
  expect(grid.includes(id)).toBe(false);
  const first = await get(link);
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(64 * 1024);
  expect(first).toContain('step 0');
  const more = /hx-get="([^"]+)"/.exec(first)?.[1];
  if (!more) throw new Error('Missing next-page link');
  expect(more.length).toBeLessThan(256);
  expect(new URL(more.replaceAll('&amp;', '&'), studio.address).searchParams.get('run')).toBe(
    url.searchParams.get('run'),
  );
  const second = await get(more.replaceAll('&amp;', '&'));
  expect(Buffer.byteLength(second)).toBeLessThanOrEqual(64 * 1024);
  expect(second).toContain('step 16');
});

it.each(['/run', '/run-pair'])(
  'does not save a candidate with an infrastructure error after %s',
  async (route) => {
    const body = form('error-candidate');
    expect((await post(route, body)).status).toBe(200);
    const result = await finish();
    expect(result).toContain('error case');
    expect(result).toContain('Complete a run of your current changes before saving');
    await post('/save', body);
    expect((await readStore()).config.prompt).toBe('saved');
  },
);

it.each([
  ['throw-saved', 'Saved run failed'],
  ['error-saved', 'Saved run has an error case'],
  ['error-candidate', 'Your changes run has an error case'],
  ['different-name', 'different eval names'],
])('refuses a pair for %s instead of falling back to an older run', async (mode, reason) => {
  await pair(form());
  const store = await readStore();
  await studio.close();
  store.config.mode = mode;
  await writeStore(store);
  studio = await startStudio(fixture);
  await until('/workspace', `value="${mode}"`);
  const result = await pair(form(mode));
  expect(result).toContain(reason);
  expect(result).not.toContain('Compared 2 of 2 cases');
  expect(result).not.toContain('Gate passed');
  expect((await readStore()).calls?.at(-1)?.prompt).toBe('candidate');
  if (mode === 'throw-saved') {
    expect((await post('/save', form(mode))).status).toBe(200);
    await poll(readStore, (value) => value.config.prompt === 'candidate');
    const afterSave = await finish();
    expect(afterSave).toContain('Saved run failed');
    expect(afterSave).not.toContain('Compared 2 of 2 cases');
  }
});

it.each([
  ['saved', 'hang-saved', 1],
  ['draft', 'gate-saved-hang-candidate', 3],
] as const)(
  'Stop during the %s side keeps one child and starts no further side',
  async (side, mode, count) => {
    const store = await readStore();
    await studio.close();
    store.config.mode = mode;
    await writeStore(store);
    studio = await startStudio(fixture);
    await until('/workspace', `value="${mode}"`);
    const body = form(mode);
    const response = await post('/run-pair', body);
    expect(response.status).toBe(200);
    const initial = await response.text();
    expect(initial).toContain('Running the saved config (1 of 2)…');
    expect(initial).not.toContain('Saved config: reused the run from');
    if (side === 'draft') {
      await poll(readStore, (value) => (value.calls?.length ?? 0) >= 1);
      await writeFile(join(folder, 'release'), 'release');
    }
    await poll(readStore, (value) => (value.calls?.length ?? 0) >= count);
    if (side === 'draft') {
      const phase = await get('/grid?busy=pair-saved');
      expect(phase).toContain('Running your changes (2 of 2)…');
      expect(phase).toContain('Saved config: ran now');
      expect(await get('/grid?busy=pair-draft')).not.toContain('id="status"');
    }
    expect((await post('/run-pair', body)).status).toBe(400);
    expect((await post('/run', body)).status).toBe(400);
    expect((await post('/stop')).status).toBe(200);
    const result = await finish();
    expect(result).toContain('Run stopped.');
    expect(result).not.toContain('Compared 2 of 2 cases');
    if (side === 'draft') {
      expect(result).toContain('At most 2 trial attempts if run with the loaded saved settings.');
    }
    expect((await readStore()).calls).toHaveLength(count);
  },
);
