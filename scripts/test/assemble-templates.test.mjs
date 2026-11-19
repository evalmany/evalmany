// The metric templates of spec/judge-templates are assembled from parts.yaml and metrics/. The first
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
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadTemplate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { assembleTemplate, assembleTemplates, writeFileAtomic } from '../assemble-templates.mjs';
import { scratchFolders } from './helpers.mjs';

const SPEC = new URL('../../spec/judge-templates/', import.meta.url);
const readJson = (url) => JSON.parse(readFileSync(url, 'utf8'));
const readYaml = (url) => parse(readFileSync(url, 'utf8'));
const parts = readYaml(new URL('parts.yaml', SPEC));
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
  const url = new URL(`metrics/${id}.yaml`, spec);
  writeFileSync(url, stringify({ ...readYaml(url), ...patch }));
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
  it('are the assembly of parts.yaml and metrics/ at the newest version of each metric', () => {
    expect(metricFiles.length).toBeGreaterThan(0);
    expect(assembleTemplates(SPEC, { check: true })).toEqual([]);
  });

  it.each(metricFiles)('%s assembles into a template that loadTemplate accepts', (file) => {
    const template = assembleTemplate(parts, readYaml(new URL(`metrics/${file}`, SPEC)));
    expect(loadTemplate(template)).toEqual(template);
  });
});

describe('assembleTemplates', () => {
  it('finds a changed part in each metric, and writes the files again only without check', () => {
    const spec = copyOfSpec();
    const before = templateTexts(spec);
    const changed = readYaml(new URL('parts.yaml', spec));
    writeFileSync(
      new URL('parts.yaml', spec),
      stringify({ ...changed, trust: `${changed.trust} Be strict.` }),
    );
    // Every metric uses the trust paragraph, so every metric file is out of date.
    const stale = assembleTemplates(spec, { check: true });
    expect(stale).toHaveLength(metricFiles.length);
    expect(stale).toContain('faithfulness.v1.json');
    expect(templateTexts(spec)).toEqual(before);
    expect(assembleTemplates(spec)).toEqual(stale);
    expect(readJson(new URL('faithfulness.v1.json', spec)).system).toContain('Be strict.');
    expect(assembleTemplates(spec, { check: true })).toEqual([]);
  });

  it('writes a changed definition into the newest version, with no new version', () => {
    const spec = copyOfSpec();
    const before = templateTexts(spec);
    const metric = readYaml(new URL('metrics/faithfulness.yaml', spec));
    changeMetric(spec, 'faithfulness', {
      definition: `${metric.definition} Do not count a repeated claim twice.`,
    });
    expect(assembleTemplates(spec, { check: true })).toEqual(['faithfulness.v1.json']);
    expect(assembleTemplates(spec)).toEqual(['faithfulness.v1.json']);
    const after = templateTexts(spec);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const [file, text] of Object.entries(before)) {
      if (file !== 'faithfulness.v1.json') expect(after[file]).toBe(text);
    }
    expect(readJson(new URL('faithfulness.v1.json', spec)).system).toContain(
      'Do not count a repeated claim twice.',
    );
    expect(assembleTemplates(spec, { check: true })).toEqual([]);
  });

  it('writes the file of a new version and never touches an older one', () => {
    const spec = copyOfSpec();
    const older = new URL('faithfulness.v1.json', spec);
    // An older file is not the assembly of anything now, and the assembler must leave it alone.
    writeFileSync(older, '{"id":"faithfulness","version":"1","note":"released"}\n');
    const before = templateTexts(spec);
    const metric = readYaml(new URL('metrics/faithfulness.yaml', spec));
    changeMetric(spec, 'faithfulness', {
      version: '2',
      definition: `${metric.definition} Do not count a repeated claim twice.`,
    });
    expect(assembleTemplates(spec)).toEqual(['faithfulness.v2.json']);
    const after = templateTexts(spec);
    expect(Object.keys(after)).toEqual([...Object.keys(before), 'faithfulness.v2.json'].sort());
    for (const [file, text] of Object.entries(before)) expect(after[file]).toBe(text);
    expect(readJson(new URL('faithfulness.v2.json', spec))).toEqual(
      assembleTemplate(parts, readYaml(new URL('metrics/faithfulness.yaml', spec))),
    );
    expect(assembleTemplates(spec, { check: true })).toEqual([]);
  });

  it('refuses a metric whose version is older than its newest file', () => {
    const spec = copyOfSpec();
    cpSync(new URL('faithfulness.v1.json', spec), new URL('faithfulness.v2.json', spec));
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/faithfulness.yaml: version 1 is older than faithfulness.v2.json',
    ]);
  });

  it('finds a missing file in a check, and writes it otherwise', () => {
    const spec = copyOfSpec();
    const file = new URL('context-sufficiency.v1.json', spec);
    const made = readJson(file);
    rmSync(file);
    expect(assembleTemplates(spec, { check: true })).toEqual(['context-sufficiency.v1.json']);
    expect(existsSync(file)).toBe(false);
    expect(assembleTemplates(spec)).toEqual(['context-sufficiency.v1.json']);
    expect(readJson(file)).toEqual(made);
  });

  it('writes nothing when another metric has a problem', () => {
    const spec = copyOfSpec();
    rmSync(new URL('context-sufficiency.v1.json', spec));
    changeMetric(spec, 'faithfulness', { version: 'two' });
    expect(problemsOf(() => assembleTemplates(spec))).toEqual([
      'metrics/faithfulness.yaml: "version" must be a whole number above 0, as a string, got "two"',
    ]);
    expect(existsSync(new URL('context-sufficiency.v1.json', spec))).toBe(false);
  });

  it.each([
    ['faithfulness', 'an unknown field', { scope: 'all' }, 'unknown field "scope"'],
    [
      'faithfulness',
      'an id that is not the file name',
      { id: 'other' },
      '"id" must be the file name without .yaml, got "other"',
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
      'an evidence field that parts.yaml has no block for',
      { evidence: ['request', 'latency'] },
      `"evidence" must name distinct fields of parts.yaml (${Object.keys(parts.evidence).join(', ')}), got ["request","latency"]`,
    ],
    [
      'faithfulness',
      'an unknown rubric mode',
      { rubric: 'always' },
      '"rubric" must be "optional" or "required", got "always"',
    ],
    [
      'faithfulness',
      'a required pass rule on a verdict metric',
      { passRule: 'required' },
      '"passRule" must be "required" in a choice metric only, got "required"',
    ],
    [
      'context-sufficiency',
      'an unknown pass rule',
      { passRule: 'optional' },
      '"passRule" must be "required" in a choice metric only, got "optional"',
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
      `metrics/${id}.yaml: ${problem}`,
    ]);
  });

  it('refuses a file of metrics/ that is not YAML, and a folder with no metric', () => {
    const spec = copyOfSpec();
    writeFileSync(new URL('metrics/notes.md', spec), 'notes');
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/notes.md: not a .yaml file',
    ]);
    rmSync(new URL('metrics/', spec), { recursive: true });
    mkdirSync(new URL('metrics/', spec));
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/ has no metric definition',
    ]);
  });

  it('reads the sources as YAML, whatever their layout, and compares the value', () => {
    const spec = copyOfSpec();
    // JSON is YAML, and a comment is not data: neither changes a template.
    writeFileSync(new URL('parts.yaml', spec), JSON.stringify(parts));
    const url = new URL('metrics/faithfulness.yaml', spec);
    writeFileSync(url, `# a note for the next editor\n${readFileSync(url, 'utf8')}`);
    expect(assembleTemplates(spec, { check: true })).toEqual([]);
  });

  it('refuses a source that YAML 1.2 rejects, with its path and line', () => {
    const spec = copyOfSpec();
    const url = new URL('metrics/faithfulness.yaml', spec);
    const text = readFileSync(url, 'utf8');
    writeFileSync(url, `${text}rubric: required\n`);
    const [message] = problemsOf(() => assembleTemplates(spec, { check: true }));
    expect(message).toContain(`${fileURLToPath(url)} as YAML`);
    expect(message).toMatch(/at line \d+/);
  });

  it('refuses a metric file that is not a mapping', () => {
    const spec = copyOfSpec();
    writeFileSync(new URL('metrics/faithfulness.yaml', spec), '- request\n- answer\n');
    expect(problemsOf(() => assembleTemplates(spec, { check: true }))).toEqual([
      'metrics/faithfulness.yaml: must be a YAML mapping',
    ]);
  });
});

describe('writeFileAtomic', () => {
  it('replaces a file and leaves no temporary file', () => {
    const folder = scratch('atomic-');
    const file = join(folder, 'template.json');
    writeFileSync(file, 'old');
    writeFileAtomic(file, 'new');
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(readdirSync(folder)).toEqual(['template.json']);
  });

  it("leaves another writer's temporary file alone", () => {
    const folder = scratch('atomic-');
    const file = join(folder, 'template.json');
    // The name that a second write from this process would have used when names held only the pid.
    const other = `${file}.${process.pid}.tmp`;
    writeFileSync(other, 'other');
    writeFileAtomic(file, 'new');
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(readFileSync(other, 'utf8')).toBe('other');
  });

  it('keeps what is there when the rename fails, and removes its temporary file', () => {
    const folder = scratch('atomic-');
    // A folder that has the name of the target: the rename cannot replace it.
    const target = join(folder, 'template.json');
    mkdirSync(target);
    expect(() => writeFileAtomic(target, 'new')).toThrow();
    expect(readdirSync(folder)).toEqual(['template.json']);
    expect(readdirSync(target)).toEqual([]);
  });

  it('writes nothing when the folder is missing', () => {
    const folder = scratch('atomic-');
    expect(() => writeFileAtomic(join(folder, 'missing', 'template.json'), 'new')).toThrow();
    expect(readdirSync(folder)).toEqual([]);
  });
});
