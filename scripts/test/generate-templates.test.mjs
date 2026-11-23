// Everything that follows from the shared templates is generated: the package constants, the Python
// copies and metrics module, the template hashes and the prompt rows of the metrics. The first test
// is the check of `pnpm test`: nothing is out of date. The others run the generator on a copy of
// the files that it reads and writes.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { generateTemplates, repoRoot } from '../generate-templates.mjs';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();
const read = (root, path) => readFileSync(join(root, path), 'utf8');
const write = (root, path, text) => writeFileSync(join(root, path), text);
const PYTHON = 'python/judge/src/trialkit/judge';
const ROWS = 'spec/fixtures/judge-prompts/metric-recipes.json';

/** A scratch root with the files that the generator reads and writes, copied from the repository. */
function copyOfRepository() {
  const root = scratch('generate-templates-');
  const copyFile = (path) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(repoRoot, path), join(root, path));
  };
  for (const folder of ['spec/judge-templates', 'spec/generation-templates']) {
    cpSync(join(repoRoot, folder), join(root, folder), { recursive: true });
  }
  for (const name of ['templates', 'metrics', 'generation-templates']) {
    copyFile(`packages/judge/src/${name}.ts`);
  }
  for (const name of readdirSync(join(repoRoot, PYTHON))) {
    if (name.endsWith('.json') || name === 'metrics.py') copyFile(`${PYTHON}/${name}`);
  }
  copyFile('spec/fixtures/judge-template-hashes.json');
  copyFile(ROWS);
  copyFile('spec/fixtures/judge-prompts/cases.json');
  return root;
}

async function problemsOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error.message.split('\n');
  }
  throw new Error('expected a problem');
}

/** Every file under `root`: its path and its text. */
function snapshot(root) {
  const files = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path] = readFileSync(path, 'utf8');
  }
  return files;
}

describe('the generated files', () => {
  it('are up to date with the templates of spec', async () => {
    expect(await generateTemplates({ check: true })).toEqual([]);
  });
});

describe('generateTemplates', () => {
  it('does not read CLI arguments when imported through a junction or symlink', () => {
    const folder = scratch('generator-link-');
    const link = join(folder, 'repo');
    symlinkSync(repoRoot, link, process.platform === 'win32' ? 'junction' : 'dir');
    const stdout = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const entry = process.argv[1]; Object.defineProperty(process, "argv", { get() { throw new Error("import read argv"); } }); await import(entry);',
        pathToFileURL(join(link, 'scripts/generate-templates.mjs')).href,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    // Importing it through a link must not inspect CLI arguments or run generation.
    expect(stdout).toBe('');
  });

  it('runs generation when the CLI path traverses a junction or symlink', () => {
    const root = copyOfRepository();
    mkdirSync(join(root, 'scripts'));
    for (const file of ['generate-templates.mjs', 'assemble-templates.mjs', 'prompt-rows.mjs']) {
      cpSync(join(repoRoot, 'scripts', file), join(root, 'scripts', file));
    }
    // Run Node by file only: no package manager may write through these dependency links.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const requireScript = createRequire(import.meta.url);
    mkdirSync(join(root, 'node_modules', '@trialkit'), { recursive: true });
    for (const name of ['@trialkit/core', '@trialkit/judge', 'yaml']) {
      symlinkSync(
        dirname(requireScript.resolve(`${name}/package.json`)),
        join(root, 'node_modules', name),
        linkType,
      );
    }
    const hashes = 'spec/fixtures/judge-template-hashes.json';
    const current = JSON.parse(read(root, hashes));
    write(root, hashes, JSON.stringify({ ...current, hashes: {} }));
    const folder = scratch('generator-cli-link-');
    const link = join(folder, 'repo');
    symlinkSync(root, link, linkType);
    const result = spawnSync(
      process.execPath,
      [join(link, 'scripts/generate-templates.mjs'), '--check'],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout, result.stderr).toContain(
      'Out of date spec/fixtures/judge-template-hashes.json',
    );
    expect(JSON.parse(read(root, hashes))).toEqual({ ...current, hashes: {} });
  });

  it('tree-shakes every unused metric and generic template', async () => {
    const requireVitest = createRequire(import.meta.resolve('vitest'));
    const { build } = await import(pathToFileURL(requireVitest.resolve('vite')).href);
    const folder = scratch('judge-bundle-');
    const bundle = async (exports) => {
      const entry = join(folder, 'entry.mjs');
      writeFileSync(entry, exports);
      const result = await build({
        configFile: false,
        logLevel: 'silent',
        build: {
          write: false,
          minify: true,
          lib: { entry, formats: ['es'] },
          rolldownOptions: { external: (id) => id.startsWith('@trialkit/') },
        },
      });
      return (Array.isArray(result) ? result[0] : result).output
        .filter((item) => item.type === 'chunk')
        .map((item) => item.code)
        .join('');
    };
    const source = pathToFileURL(join(repoRoot, 'packages/judge/src/metrics.ts')).href;
    const single = await bundle(`export { faithfulnessV1 } from ${JSON.stringify(source)}`);
    const all = await bundle(`export * from ${JSON.stringify(source)}`);
    expect(single).toContain('faithfulness');
    expect(single).not.toContain('answer-relevance');
    expect(Buffer.byteLength(single)).toBeLessThan(Buffer.byteLength(all) / 4);
    const templates = pathToFileURL(join(repoRoot, 'packages/judge/src/templates.ts')).href;
    const generic = await bundle(`export { rubricV1 } from ${JSON.stringify(templates)}`);
    expect(generic).toContain('impartial grader');
    expect(generic).not.toContain('impartial classifier');
  });
  it('leaves formatted templates and prompt hashes unchanged when nothing is stale', async () => {
    const root = copyOfRepository();
    const before = snapshot(root);
    expect(await generateTemplates({ root })).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  it('writes every file that follows from a changed definition, and then finds nothing', async () => {
    const root = copyOfRepository();
    const url = 'spec/judge-templates/metrics/faithfulness.yaml';
    const metric = parse(read(root, url));
    write(root, url, stringify({ ...metric, definition: `${metric.definition} Be careful here.` }));
    const expected = [
      'spec/judge-templates/faithfulness.v1.json',
      'packages/judge/src/metrics.ts',
      `${PYTHON}/faithfulness.v1.json`,
      'spec/fixtures/judge-template-hashes.json',
      ROWS,
    ];
    // A check names every file that is out of date: the metric template and what follows from it.
    expect(await generateTemplates({ root, check: true })).toEqual(expected);
    expect(await generateTemplates({ root })).toEqual(expected);
    for (const file of ['packages/judge/src/metrics.ts', `${PYTHON}/faithfulness.v1.json`, ROWS]) {
      expect(read(root, file)).toContain('Be careful here.');
    }
    expect(await generateTemplates({ root, check: true })).toEqual([]);
    expect(Object.keys(snapshot(root)).filter((path) => path.endsWith('.tmp'))).toEqual([]);
  });

  it('writes the pairwise template to templates.ts, not to the metrics, with its row, in one run', async () => {
    const root = copyOfRepository();
    const parts = 'spec/judge-templates/parts.yaml';
    const changed = parse(read(root, parts));
    const responseA = `${changed.evidence.responseA} Read it whole.`;
    write(root, parts, stringify({ ...changed, evidence: { ...changed.evidence, responseA } }));
    // The rows of the pairwise template come from the template, not from the built judge, which
    // knows only the old text: one run writes them.
    expect(await generateTemplates({ root })).toEqual([
      'spec/judge-templates/preference.v1.json',
      'packages/judge/src/templates.ts',
      `${PYTHON}/preference.v1.json`,
      'spec/fixtures/judge-template-hashes.json',
      ROWS,
    ]);
    expect(await generateTemplates({ root, check: true })).toEqual([]);
    const [row] = JSON.parse(read(root, ROWS)).filter(({ id }) => id === 'preference');
    expect(row).toMatchObject({ kind: 'pairwise', version: '1' });
    expect(row.system).toContain('Read it whole.');
    expect(row.users).toHaveLength(2);
    expect(read(root, 'packages/judge/src/templates.ts')).toContain(
      'export const preferenceV1: JudgeTemplate',
    );
    expect(read(root, 'packages/judge/src/metrics.ts')).not.toContain('preferenceV1');
    expect(read(root, `${PYTHON}/metrics.py`)).not.toContain('preference_v1');
  });

  it('leaves every file as it was when a part breaks the templates', async () => {
    const root = copyOfRepository();
    const parts = 'spec/judge-templates/parts.yaml';
    const changed = parse(read(root, parts));
    write(root, parts, stringify({ ...changed, trust: `${changed.trust} {{typo}}` }));
    const before = snapshot(root);
    const problems = await problemsOf(generateTemplates({ root }));
    // Every template assembled from the parts (each metric and the pairwise template) is refused,
    // and none of the files is written.
    expect(problems).toHaveLength(readdirSync(join(root, 'spec/judge-templates/metrics')).length);
    for (const problem of problems) {
      expect(problem).toMatch(/^spec\/judge-templates\/[\w-]+\.v\d+\.json: .*\{\{typo\}\}/);
    }
    expect(snapshot(root)).toEqual(before);
  });

  it('writes the prompt row of a new version from the row of the newest older version', async () => {
    const root = copyOfRepository();
    const url = 'spec/judge-templates/metrics/faithfulness.yaml';
    const metric = parse(read(root, url));
    const definition = `${metric.definition} Be careful here.`;
    write(root, url, stringify({ ...metric, version: '2', definition }));
    await generateTemplates({ root });
    const rows = JSON.parse(read(root, ROWS));
    // The new row follows the row that it was made from, and that row stays.
    const index = rows.findIndex((row) => row.id === 'faithfulness' && row.version === '1');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(rows.slice(index, index + 2).map((row) => `${row.id}@${row.version}`)).toEqual([
      'faithfulness@1',
      'faithfulness@2',
    ]);
    const [older, newer] = rows.slice(index, index + 2);
    expect(newer).toMatchObject({ rubric: older.rubric, evidence: older.evidence });
    expect(newer.system).toContain('Be careful here.');
    expect(older.system).not.toContain('Be careful here.');
    expect(await generateTemplates({ root, check: true })).toEqual([]);
  });

  it('refuses a template that loadTemplate refuses, and writes nothing that depends on it', async () => {
    const root = copyOfRepository();
    const file = 'spec/judge-templates/rubric.v1.json';
    const template = JSON.parse(read(root, file));
    write(root, file, JSON.stringify({ ...template, system: `${template.system} {{rubirc}}` }));
    const before = read(root, 'packages/judge/src/templates.ts');
    const problems = await problemsOf(generateTemplates({ root }));
    expect(problems).toEqual([
      expect.stringMatching(/^spec\/judge-templates\/rubric\.v1\.json: .*\{\{rubirc\}\}/),
    ]);
    expect(read(root, 'packages/judge/src/templates.ts')).toBe(before);
  });

  it('refuses a file that is not named for its id and version', async () => {
    const root = copyOfRepository();
    cpSync(
      join(root, 'spec/judge-templates/rubric.v1.json'),
      join(root, 'spec/judge-templates/rubric.v9.json'),
    );
    expect(await problemsOf(generateTemplates({ root, check: true }))).toEqual([
      'spec/judge-templates/rubric.v9.json: must be named rubric.v1.json',
    ]);
  });

  it('refuses a file name that both template folders use', async () => {
    const root = copyOfRepository();
    const generation = JSON.parse(read(root, 'spec/generation-templates/cases.v1.json'));
    write(
      root,
      'spec/generation-templates/rubric.v1.json',
      JSON.stringify({ ...generation, id: 'rubric' }),
    );
    expect(await problemsOf(generateTemplates({ root, check: true }))).toContain(
      'rubric.v1.json is in spec/judge-templates and in spec/generation-templates: the Python package has one folder for both',
    );
  });

  it('refuses a generation template whose placeholders are not the ones that its prompts use', async () => {
    const root = copyOfRepository();
    const file = 'spec/generation-templates/cases.v1.json';
    const template = JSON.parse(read(root, file));
    write(root, file, JSON.stringify({ ...template, placeholders: ['count'] }));
    expect(await problemsOf(generateTemplates({ root, check: true }))).toEqual([
      `spec/generation-templates/cases.v1.json: "placeholders" must list the ones that its prompts use, ["count","seed","source"]`,
    ]);
  });

  it('refuses a placeholder in a generation system prompt even when it is listed', async () => {
    const root = copyOfRepository();
    const file = 'spec/generation-templates/cases.v1.json';
    const template = JSON.parse(read(root, file));
    write(root, file, JSON.stringify({ ...template, system: `${template.system} {{count}}` }));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      'spec/generation-templates/cases.v1.json: "system" must have no placeholder, got {{count}}',
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it('finds a Python copy that spec no longer has, and removes it', async () => {
    const root = copyOfRepository();
    write(root, `${PYTHON}/gone.v1.json`, '{}');
    expect(await generateTemplates({ root, check: true })).toEqual([`${PYTHON}/gone.v1.json`]);
    await generateTemplates({ root });
    expect(existsSync(join(root, `${PYTHON}/gone.v1.json`))).toBe(false);
    expect(readdirSync(join(root, PYTHON)).filter((name) => name.endsWith('.json'))).not.toContain(
      'gone.v1.json',
    );
  });

  it('refuses a metric without a prompt row, and a row without a metric', async () => {
    const root = copyOfRepository();
    const rows = JSON.parse(read(root, ROWS));
    const faithfulness = rows.find((row) => row.id === 'faithfulness' && row.version === '1');
    if (faithfulness === undefined) throw new Error('missing faithfulness@1 row');
    write(
      root,
      ROWS,
      JSON.stringify([
        ...rows.filter((row) => row !== faithfulness),
        { ...faithfulness, version: '9' },
      ]),
    );
    const problems = await problemsOf(generateTemplates({ root, check: true }));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(
      /^no row for faithfulness@1: add \{ "id", "version", "kind": "metric"/,
    );
    expect(problems[1]).toBe('the row for faithfulness@9 has no metric template');
    rmSync(join(root, ROWS));
  });

  it('regenerates generic prompt bytes and hashes without changing their inputs', async () => {
    const root = copyOfRepository();
    const path = 'spec/fixtures/judge-prompts/cases.json';
    const rows = JSON.parse(read(root, path));
    write(
      root,
      path,
      JSON.stringify(
        rows.map((row) => ({
          ...row,
          system: 'stale',
          user: 'stale',
          promptHash: 'sha256:0',
        })),
      ),
    );
    expect(await generateTemplates({ root, check: true })).toEqual([path]);
    await generateTemplates({ root });
    expect(JSON.parse(read(root, path))).toEqual(rows);
  });

  it('keeps the input columns of a prompt row and makes the others', async () => {
    const root = copyOfRepository();
    const rows = JSON.parse(read(root, ROWS));
    const staled = rows.map((row) => ({
      ...row,
      system: 'stale',
      user: 'stale',
      promptHash: 'sha256:0',
    }));
    write(root, ROWS, JSON.stringify(staled));
    expect(await generateTemplates({ root, check: true })).toEqual([ROWS]);
    await generateTemplates({ root });
    expect(JSON.parse(read(root, ROWS))).toEqual(rows);
  });
});
