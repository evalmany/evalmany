// The metric templates of spec/judge-templates are assembled from parts.json and metrics/. The first
// test is the check of `pnpm test`: each metric's newest file is its assembly. The others run the
// assembler on a copy of the folder.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadTemplate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import {
  assembleTemplate,
  assembleTemplates,
} from '../../packages/judge/scripts/assemble-templates.mjs';
import { scratchFolders } from './helpers.mjs';

const SPEC = new URL('../../spec/judge-templates/', import.meta.url);
const readJson = (url) => JSON.parse(readFileSync(url, 'utf8'));
const parts = readJson(new URL('parts.json', SPEC));
const metricFiles = readdirSync(new URL('metrics/', SPEC)).sort();
const scratch = scratchFolders();

/** A copy of spec/judge-templates in a scratch folder, as a URL that ends with a slash. */
function copyOfSpec() {
  const folder = scratch('judge-templates-');
  cpSync(SPEC, folder, { recursive: true });
  return pathToFileURL(`${folder}/`);
}

/** The text of each template file of the folder. */
function templateTexts(spec) {
  const files = readdirSync(spec).filter((file) => /\.v[^.]+\.json$/.test(file));
  return Object.fromEntries(files.map((file) => [file, readFileSync(new URL(file, spec), 'utf8')]));
}

function changeMetric(spec, id, patch) {
  const url = new URL(`metrics/${id}.json`, spec);
  writeFileSync(url, JSON.stringify({ ...readJson(url), ...patch }));
}

function problemsOf(run) {
  try {
    run();
  } catch (error) {
    return error.message.split('\n');
  }
  throw new Error('expected a problem');
}

describe('the metric templates of spec', () => {
  it('are the assembly of parts.json and metrics/ at the newest version of each metric', () => {
    expect(metricFiles.length).toBeGreaterThan(0);
    expect(assembleTemplates(SPEC, { check: true })).toEqual([]);
  });

  it.each(metricFiles)('%s assembles into a template that loadTemplate accepts', (file) => {
    const template = assembleTemplate(parts, readJson(new URL(`metrics/${file}`, SPEC)));
    expect(loadTemplate(template)).toEqual(template);
  });
});

describe('assembleTemplates', () => {
  it('fails for a changed part without a new version, and rewrites no released file', () => {
    const spec = copyOfSpec();
    const before = templateTexts(spec);
    const changed = readJson(new URL('parts.json', spec));
    writeFileSync(
      new URL('parts.json', spec),
      JSON.stringify({ ...changed, trust: `${changed.trust} Be strict.` }),
    );
    for (const check of [true, false]) {
      const problems = problemsOf(() => assembleTemplates(spec, { check }));
      // Every metric uses the trust paragraph, so every metric needs a new version.
      expect(problems).toHaveLength(metricFiles.length);
      expect(problems).toContain(
        'faithfulness.v2.json differs from the assembly of parts.json and metrics/faithfulness.json. A released file never changes: give metrics/faithfulness.json a new version',
      );
    }
    expect(templateTexts(spec)).toEqual(before);
  });

  it('writes the file of a new version and keeps the released one', () => {
    const spec = copyOfSpec();
    const before = templateTexts(spec);
    const metric = readJson(new URL('metrics/faithfulness.json', spec));
    changeMetric(spec, 'faithfulness', {
      version: '3',
      definition: `${metric.definition} Do not count a repeated claim twice.`,
    });
    expect(assembleTemplates(spec)).toEqual(['faithfulness.v3.json']);
    const after = templateTexts(spec);
    expect(Object.keys(after)).toEqual([...Object.keys(before), 'faithfulness.v3.json'].sort());
    for (const [file, text] of Object.entries(before)) expect(after[file]).toBe(text);
    expect(readJson(new URL('faithfulness.v3.json', spec))).toEqual(
      assembleTemplate(parts, readJson(new URL('metrics/faithfulness.json', spec))),
    );
    expect(assembleTemplates(spec, { check: true })).toEqual([]);
  });

  it('refuses a metric whose version is older than its newest file', () => {
    const spec = copyOfSpec();
    cpSync(new URL('faithfulness.v2.json', spec), new URL('faithfulness.v3.json', spec));
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/faithfulness.json: version 2 is older than faithfulness.v3.json',
    ]);
  });

  it('finds a missing file in a check, and writes it otherwise', () => {
    const spec = copyOfSpec();
    const file = new URL('context-sufficiency.v2.json', spec);
    const released = readJson(file);
    rmSync(file);
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'context-sufficiency.v2.json is missing: run pnpm --filter @trialkit/judge generate',
    ]);
    expect(existsSync(file)).toBe(false);
    expect(assembleTemplates(spec)).toEqual(['context-sufficiency.v2.json']);
    expect(readJson(file)).toEqual(released);
  });

  it('writes nothing when another metric has a problem', () => {
    const spec = copyOfSpec();
    rmSync(new URL('context-sufficiency.v2.json', spec));
    changeMetric(spec, 'faithfulness', { version: 'two' });
    expect(problemsOf(() => assembleTemplates(spec))).toEqual([
      'metrics/faithfulness.json: "version" must be a whole number above 0, as a string, got "two"',
    ]);
    expect(existsSync(new URL('context-sufficiency.v2.json', spec))).toBe(false);
  });

  it.each([
    ['faithfulness', 'an unknown field', { scope: 'all' }, 'unknown field "scope"'],
    [
      'faithfulness',
      'an id that is not the file name',
      { id: 'other' },
      '"id" must be the file name without .json, got "other"',
    ],
    [
      'faithfulness',
      'a blank definition',
      { definition: ' ' },
      '"definition" must be a nonblank string, got " "',
    ],
    [
      'faithfulness',
      'an unknown output',
      { output: 'score' },
      '"output" must be "verdict" or "choice", got "score"',
    ],
    [
      'faithfulness',
      'an evidence field that parts.json has no block for',
      { evidence: ['request', 'latency'] },
      `"evidence" must name distinct fields of parts.json (${Object.keys(parts.evidence).join(', ')}), got ["request","latency"]`,
    ],
    [
      'faithfulness',
      'an unknown rubric mode',
      { rubric: 'always' },
      '"rubric" must be "optional" or "required", got "always"',
    ],
    [
      'faithfulness',
      'choices in a verdict metric',
      { choices: { yes: 1 } },
      '"choices" must map each label to a score from 0 to 1, in a choice metric only, got {"yes":1}',
    ],
    [
      'context-sufficiency',
      'a choice metric with a score above 1',
      { choices: { sufficient: 2 } },
      '"choices" must map each label to a score from 0 to 1, in a choice metric only, got {"sufficient":2}',
    ],
  ])('refuses %s: %s', (id, _name, patch, problem) => {
    const spec = copyOfSpec();
    changeMetric(spec, id, patch);
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      `metrics/${id}.json: ${problem}`,
    ]);
  });

  it('refuses a file of metrics/ that is not JSON, and a folder with no metric', () => {
    const spec = copyOfSpec();
    writeFileSync(new URL('metrics/notes.md', spec), 'notes');
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/notes.md: not a .json file',
    ]);
    rmSync(new URL('metrics/', spec), { recursive: true });
    mkdirSync(new URL('metrics/', spec));
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/ has no metric definition',
    ]);
  });
});
