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
import { formatWithBiome } from '../format-with-biome.mjs';
import { generateTemplates, repoRoot } from '../generate-templates.mjs';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();
const read = (root, path) => readFileSync(join(root, path), 'utf8');
const write = (root, path, text) => writeFileSync(join(root, path), text);
const PYTHON = 'python/judge/src/evalmany/judge';
const REPLAY = 'python/replay/src/evalmany/replay';
const ROWS = 'spec/fixtures/judge-prompts/metric-recipes.json';
const SETS = 'spec/fixtures/decisions/metric-sets.json';
const AUTHORED = 'spec/judge-templates/decision-sets.yaml';
const FAITHFULNESS = 'spec/judge-templates/metrics/faithfulness.yaml';
const OLD_TEMPLATE = 'spec/judge-templates/faithfulness.v1.json';
const TABLES = 'spec/redteam/substitutions.json';
const REDTEAM_TS = 'packages/redteam/src/substitutions.ts';
const REDTEAM_PY = 'python/redteam/src/evalmany/redteam/_substitutions.py';
const CATALOG = 'spec/redteam/catalog.json';
const CATALOG_SCHEMA = 'spec/schemas/redteam-catalog.schema.json';
const CATALOG_TS = 'packages/redteam/src/catalog.ts';
const CATALOG_PY = 'python/redteam/src/evalmany/redteam/_catalog.py';
const JUDGE_TAGS_TS = 'packages/judge/src/attack-categories.ts';
const JUDGE_TAGS_PY = `${PYTHON}/_attack_categories.py`;
const ATTACK_REQUESTS = 'spec/fixtures/generate-attacks/requests.json';
const GUIDE = 'docs/guide.md';
const SUMMARY = 'examples/metric-recipes/results/SUMMARY.md';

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
  for (const name of [
    'templates',
    'metrics',
    'generation-templates',
    'attack-categories',
    'metric-decisions',
    'vision-recipes',
  ]) {
    copyFile(`packages/judge/src/${name}.ts`);
  }
  for (const name of readdirSync(join(repoRoot, PYTHON))) {
    if (
      name.endsWith('.json') ||
      ['metrics.py', '_metric_decisions.py', '_attack_categories.py'].includes(name)
    ) {
      copyFile(`${PYTHON}/${name}`);
    }
  }
  for (const name of ['httpx.py', 'httpx2.py']) copyFile(`${REPLAY}/${name}`);
  copyFile('spec/fixtures/judge-template-hashes.json');
  copyFile(SETS);
  copyFile(ROWS);
  copyFile('spec/fixtures/judge-prompts/cases.json');
  copyFile(ATTACK_REQUESTS);
  for (const path of [TABLES, REDTEAM_TS, REDTEAM_PY]) copyFile(path);
  for (const path of [CATALOG, CATALOG_SCHEMA, CATALOG_TS, CATALOG_PY, GUIDE, SUMMARY])
    copyFile(path);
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

function promoteFaithfulness(root) {
  const metric = parse(read(root, FAITHFULNESS));
  write(root, FAITHFULNESS, stringify({ ...metric, version: '2' }));
  const authored = parse(read(root, AUTHORED));
  const revised = authored['faithfulness@1'];
  delete authored['faithfulness@1'];
  revised.questions[0].text += ' Judge each claim independently.';
  authored['faithfulness@2'] = revised;
  write(root, AUTHORED, stringify(authored));
}

describe('the generated files', () => {
  it('are up to date with the templates of spec', async () => {
    expect(await generateTemplates({ check: true })).toEqual([]);
  });
});

/** Every semicolon-delimited edge must name existing questions for that metric. */
function edgeProblems(name, column, text, count) {
  const problems = [];
  for (const edge of text.split(';')) {
    const match = /^.+ \((`q[1-9]\d*`(?:, `q[1-9]\d*`)*)\)$/.exec(edge.trim());
    if (!match) {
      problems.push(`${name}: ${column} edge has no question mapping: ${edge.trim()}`);
      continue;
    }
    for (const reference of match[1].matchAll(/`q(\d+)`/g)) {
      if (Number(reference[1]) > count) {
        problems.push(`${name}: ${column} edge names missing ${reference[0]}`);
      }
    }
  }
  return problems;
}

function coverageProblems(sets, table) {
  const problems = [];
  const rows = table
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) =>
      line
        .split('|')
        .slice(1, 4)
        .map((cell) => cell.trim()),
    );
  const names = rows.map(([name]) => name.slice(1, -1));
  if (JSON.stringify([...names].sort()) !== JSON.stringify(Object.keys(sets).sort())) {
    problems.push('coverage rows must name every verdict set exactly once');
  }
  for (const [name, passing, failing] of rows) {
    const questions = sets[name.slice(1, -1)]?.questions;
    if (!questions) continue;
    problems.push(...edgeProblems(name, 'passing', passing, questions.length));
    problems.push(...edgeProblems(name, 'failing', failing, questions.length));
  }
  return problems;
}

const verdictSets = () =>
  Object.fromEntries(
    Object.entries(JSON.parse(read(repoRoot, SETS))).filter(([, set]) => set.questions.length > 1),
  );

it('maps every verdict coverage edge to an existing question', () => {
  const sets = verdictSets();
  const table = read(repoRoot, 'spec/judge-templates/decision-sets.md');
  expect(coverageProblems(sets, table)).toEqual([]);
  const missing = table.replace('Relevant false answer (`q1`)', 'Relevant false answer');
  expect(coverageProblems(sets, missing)).toContain(
    '`answer-relevance@1`: passing edge has no question mapping: Relevant false answer',
  );
  const unknown = table.replace('Relevant false answer (`q1`)', 'Relevant false answer (`q9`)');
  expect(coverageProblems(sets, unknown)).toContain(
    '`answer-relevance@1`: passing edge names missing `q9`',
  );
});

it('maps each shared verdict fail edge to its fixture question', () => {
  const table = read(repoRoot, 'spec/judge-templates/decision-sets.md');
  const { cases } = JSON.parse(read(repoRoot, 'spec/fixtures/decisions/metric-verdict-edges.json'));
  expect(cases.map((row) => row.metric).sort()).toEqual(Object.keys(verdictSets()).sort());
  for (const { metric, failQuestion, failEdge } of cases) {
    const line = table.split('\n').find((item) => item.startsWith(`| \`${metric}\``));
    expect(line).toBeDefined();
    const edge = line
      ?.split('|')[3]
      .split(';')
      .find((item) => item.trim().startsWith(`${failEdge} (`));
    expect(edge, `${metric}: ${failEdge}`).toContain(`\`${failQuestion}\``);
  }
});

/** A fixture edge must be present in the metric's failing column with its named question. */
function recipeEdgeMapped(table, metric, failure) {
  const line = table.split('\n').find((item) => item.startsWith(`| \`${metric}\``));
  const edge = line
    ?.split('|')[3]
    .split(';')
    .find((item) => item.trim().startsWith(`${failure.edge} (`));
  return edge?.includes(`\`${failure.question}\``) ?? false;
}

it('maps every labeled recipe failure to the coverage question for its edge', () => {
  const table = read(repoRoot, 'spec/judge-templates/decision-sets.md');
  const { cases } = JSON.parse(
    read(repoRoot, 'spec/fixtures/decisions/metric-verdict-recipes.json'),
  );
  expect(cases.map((row) => row.metric).sort()).toEqual(Object.keys(verdictSets()).sort());
  for (const row of cases) {
    const failures = [row.fail, ...(row.additional ?? []).filter((item) => item.label === false)];
    for (const failure of failures) {
      expect(recipeEdgeMapped(table, row.metric, failure), `${row.metric}: ${failure.case}`).toBe(
        true,
      );
    }
  }
  const repeated = cases.find((row) => row.metric === 'step-efficiency@1').fail;
  expect(repeated.question).toBe('q2');
  expect(recipeEdgeMapped(table, 'step-efficiency@1', { ...repeated, question: 'q1' })).toBe(false);
});

describe('generateTemplates', () => {
  it('refuses a missing or invalid verdict set without writing any generated file', async () => {
    const root = copyOfRepository();
    const sets = parse(read(root, AUTHORED));
    const original = sets['faithfulness@1'];
    delete sets['faithfulness@1'];
    write(root, AUTHORED, stringify(sets));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      'faithfulness@1: missing decision question set',
    ]);
    expect(snapshot(root)).toEqual(before);
    sets['faithfulness@1'] = { ...original, threshold: 2 };
    write(root, AUTHORED, stringify(sets));
    const invalid = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      'faithfulness@1: unknown decision set field "threshold"; supply questions only',
    ]);
    expect(snapshot(root)).toEqual(invalid);
  });
  it('refuses duplicate and unused active bindings before writing', async () => {
    const root = copyOfRepository();
    const authored = read(root, AUTHORED);
    const sets = parse(authored);
    write(root, AUTHORED, `${authored}${stringify({ 'faithfulness@1': sets['faithfulness@1'] })}`);
    const duplicated = snapshot(root);
    await expect(generateTemplates({ root })).rejects.toThrow('Map keys must be unique');
    expect(snapshot(root)).toEqual(duplicated);

    sets.faithfulness = sets['faithfulness@1'];
    write(root, AUTHORED, stringify(sets));
    const unused = snapshot(root);
    await expect(generateTemplates({ root })).rejects.toThrow(
      'decision sets have no active verdict metric: faithfulness',
    );
    expect(snapshot(root)).toEqual(unused);
  });

  it('refuses undeclared evidence fields in authored and derived questions', async () => {
    for (const [reference, field] of [
      ['reference', 'reference'],
      ['state.secret', 'secret'],
      ['state["private"]', 'private'],
    ]) {
      const root = copyOfRepository();
      const sets = parse(read(root, AUTHORED));
      sets['faithfulness@1'].questions[0].text += ` Compare ${reference}.`;
      write(root, AUTHORED, stringify(sets));
      const before = snapshot(root);
      expect(await problemsOf(generateTemplates({ root }))).toEqual([
        `faithfulness@1: questions[0] names undeclared evidence field ${field}`,
      ]);
      expect(snapshot(root)).toEqual(before);
    }

    for (const field of ['plan', 'answer']) {
      const choiceRoot = copyOfRepository();
      const choicePath = 'spec/judge-templates/metrics/context-sufficiency.yaml';
      const choice = parse(read(choiceRoot, choicePath));
      choice.definition += ` Compare ${field}.`;
      write(choiceRoot, choicePath, stringify(choice));
      const choiceBefore = snapshot(choiceRoot);
      expect(await problemsOf(generateTemplates({ root: choiceRoot }))).toEqual([
        `context-sufficiency@1: questions[0] names undeclared evidence field ${field}`,
      ]);
      expect(snapshot(choiceRoot)).toEqual(choiceBefore);
    }
  });

  it('accepts explicit references to declared evidence and the trusted rubric', async () => {
    const root = copyOfRepository();
    const sets = parse(read(root, AUTHORED));
    sets['faithfulness@1'].questions[0].text += ' Read state.answer and state["rubric"].';
    write(root, AUTHORED, stringify(sets));
    const changed = await generateTemplates({ root });
    expect(changed).toContain('packages/judge/src/metric-decisions.ts');
    expect(await generateTemplates({ root, check: true })).toEqual([]);
  });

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
      // One Node process has a 120 s hang guard. The Vitest limit is longer.
      { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 },
    );
    // Importing it through a link must not inspect CLI arguments or run generation.
    expect(stdout).toBe('');
  });

  it('runs generation when the CLI path traverses a junction or symlink', () => {
    const root = copyOfRepository();
    mkdirSync(join(root, 'scripts'));
    for (const file of [
      'generate-templates.mjs',
      'assemble-templates.mjs',
      'format-with-biome.mjs',
      'marker-block.mjs',
      'prompt-rows.mjs',
      'recipe-table.mjs',
      'redteam-catalog.mjs',
    ]) {
      cpSync(join(repoRoot, 'scripts', file), join(root, 'scripts', file));
    }
    // Run Node by file only: no package manager may write through these dependency links.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const requireScript = createRequire(import.meta.url);
    mkdirSync(join(root, 'node_modules', '@evalmany'), { recursive: true });
    mkdirSync(join(root, 'node_modules', '@biomejs'), { recursive: true });
    for (const name of ['@biomejs/biome', '@evalmany/core', '@evalmany/judge', 'ajv', 'yaml']) {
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
        // One generator process has a 120 s hang guard. The Vitest limit is longer.
        timeout: 120_000,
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
          rolldownOptions: { external: (id) => id.startsWith('@evalmany/') },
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
      'packages/judge/src/metric-decisions.ts',
      `${PYTHON}/_metric_decisions.py`,
      SETS,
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

  it('writes the httpx2 adapter from the httpx adapter', async () => {
    const root = copyOfRepository();
    const source = `${REPLAY}/httpx.py`;
    write(root, source, read(root, source).replace('class _Transport(', 'class _Wrapper('));
    expect(await generateTemplates({ root, check: true })).toEqual([`${REPLAY}/httpx2.py`]);
    await generateTemplates({ root });
    const generated = read(root, `${REPLAY}/httpx2.py`);
    expect(generated).toContain('import httpx2\n');
    expect(generated).toContain('class _Wrapper(httpx2.BaseTransport, httpx2.AsyncBaseTransport):');
    expect(generated.split('from __future__')[1]).not.toMatch(/\bhttpx\b/);
    expect(await generateTemplates({ root, check: true })).toEqual([]);
  });

  it('refuses an httpx adapter without its import marker and leaves httpx2 as it was', async () => {
    const root = copyOfRepository();
    const source = `${REPLAY}/httpx.py`;
    write(root, source, read(root, source).replace('from __future__ import annotations', ''));
    const before = read(root, `${REPLAY}/httpx2.py`);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      `${source}: cannot find "from __future__" to cut the module docstring`,
    ]);
    expect(read(root, `${REPLAY}/httpx2.py`)).toBe(before);
  });

  it('writes the tables of both redteam packages from the one table of spec, and then finds nothing', async () => {
    const root = copyOfRepository();
    const { leetspeak, ...rest } = JSON.parse(read(root, TABLES));
    const changed = { ...rest, leetspeak: { ...leetspeak, a: '@', b: '\u{1f600}' } };
    write(root, TABLES, `${JSON.stringify(changed, null, 2)}\n`);
    expect(await generateTemplates({ root, check: true })).toEqual([REDTEAM_TS, REDTEAM_PY]);
    await generateTemplates({ root });
    expect(read(root, REDTEAM_TS)).toContain('["a", "@"],\n');
    expect(read(root, REDTEAM_TS)).toContain('["b", "\\u{1f600}"],\n');
    expect(read(root, REDTEAM_PY)).toContain('"a": "@",\n');
    expect(read(root, REDTEAM_PY)).toContain('"b": "\\U0001f600",\n');
    expect(await generateTemplates({ root, check: true })).toEqual([]);
  });

  it('writes the constants of both redteam packages, the tags of both judge packages and the table of the guide from the one catalog, and then finds nothing', async () => {
    const root = copyOfRepository();
    const catalog = JSON.parse(read(root, CATALOG));
    catalog.categories[0].description = 'A changed description.';
    write(root, CATALOG, `${JSON.stringify(catalog, null, 2)}\n`);
    // `rt:prompt-injection` is the first category: its attack rows show the description.
    expect(await generateTemplates({ root, check: true })).toEqual([
      CATALOG_TS,
      CATALOG_PY,
      JUDGE_TAGS_TS,
      JUDGE_TAGS_PY,
      GUIDE,
      ATTACK_REQUESTS,
    ]);
    await generateTemplates({ root });
    expect(read(root, CATALOG_TS)).toContain('description: "A changed description.",\n');
    expect(read(root, CATALOG_PY)).toContain('"A changed description."\n');
    expect(read(root, JUDGE_TAGS_TS)).toContain(
      '["rt:prompt-injection", "A changed description."],\n',
    );
    expect(read(root, JUDGE_TAGS_PY)).toContain(
      '"rt:prompt-injection": (\n        "A changed description."\n',
    );
    expect(read(root, GUIDE)).toContain('| A changed description. ');
    expect(read(root, ATTACK_REQUESTS)).toContain('\\"description\\":\\"A changed description.\\"');
    expect(await generateTemplates({ root, check: true })).toEqual([]);
  });

  it('makes the request of each attack row from the templates and the catalog, and keeps its options', async () => {
    const root = copyOfRepository();
    const rows = JSON.parse(read(root, ATTACK_REQUESTS));
    const stale = rows.calls.map(({ why, options }) => ({
      why,
      options,
      request: { user: 'stale' },
    }));
    write(root, ATTACK_REQUESTS, JSON.stringify({ ...rows, calls: stale }));
    expect(await generateTemplates({ root, check: true })).toEqual([ATTACK_REQUESTS]);
    await generateTemplates({ root });
    expect(JSON.parse(read(root, ATTACK_REQUESTS))).toEqual(rows);
  });

  it('changes only the prompt hash of an attack row when the system prompt changes, and only for the template that changed', async () => {
    const root = copyOfRepository();
    const file = 'spec/judge-templates/generation/attacks.v1.yaml';
    const template = parse(read(root, file));
    write(root, file, stringify({ ...template, system: `${template.system} Be brief.` }));
    await generateTemplates({ root });
    const before = JSON.parse(readFileSync(join(repoRoot, ATTACK_REQUESTS), 'utf8')).calls;
    const after = JSON.parse(read(root, ATTACK_REQUESTS)).calls;
    for (const [index, row] of after.entries()) {
      const { promptHash, ...kept } = row.request;
      const { promptHash: oldHash, ...old } = before[index].request;
      expect(kept).toEqual(old);
      expect(promptHash === oldHash, row.why).toBe(row.options.source !== undefined);
    }
  });

  it('refuses an attack row whose tag is no category of the catalog, and writes nothing', async () => {
    const root = copyOfRepository();
    const rows = JSON.parse(read(root, ATTACK_REQUESTS));
    rows.calls[0].options.vulnerability = 'rt:nothing';
    write(root, ATTACK_REQUESTS, JSON.stringify(rows));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      `requests.json "${rows.calls[0].why}": no category of the catalog has the tag rt:nothing`,
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it('refuses a catalog with a problem, names it and writes nothing', async () => {
    const root = copyOfRepository();
    const catalog = JSON.parse(read(root, CATALOG));
    catalog.categories[0].graders.push('noSuchV1');
    write(root, CATALOG, JSON.stringify(catalog));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      `${CATALOG}: /categories/0/graders/2 is "noSuchV1", which is not in graders`,
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it('finds a guide whose recipe table lacks a row, and writes it again', async () => {
    const root = copyOfRepository();
    const guide = read(root, GUIDE);
    write(root, GUIDE, guide.replace(/^\| \[`faithfulnessV1`\].*\n/m, ''));
    expect(await generateTemplates({ root, check: true })).toEqual([GUIDE]);
    await generateTemplates({ root });
    expect(read(root, GUIDE)).toBe(guide);
  });

  it('refuses a guide without the markers of the recipe table, and writes nothing', async () => {
    const root = copyOfRepository();
    write(root, GUIDE, read(root, GUIDE).replace('<!-- metric-recipes:end -->', ''));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      `${GUIDE}: needs one <!-- metric-recipes:start --> line, then one <!-- metric-recipes:end --> line (the recipe table)`,
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it('refuses a guide without the markers of the table, and writes nothing', async () => {
    const root = copyOfRepository();
    write(root, GUIDE, read(root, GUIDE).replace('<!-- redteam-catalog:end -->', ''));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      `${GUIDE}: needs one <!-- redteam-catalog:start --> line, then one <!-- redteam-catalog:end --> line (the table of ${CATALOG})`,
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it('refuses a table that is not letters with one other code point each, and writes nothing', async () => {
    const root = copyOfRepository();
    const { description } = JSON.parse(read(root, TABLES));
    const broken = { description, leetspeak: { ab: '4', c: 'cc', d: 'd' }, homoglyph: [] };
    write(root, TABLES, JSON.stringify(broken));
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      'spec/redteam/substitutions.json: leetspeak: the key "ab" is not one ASCII letter',
      'spec/redteam/substitutions.json: leetspeak["c"] must be one code point other than its key, got "cc"',
      'spec/redteam/substitutions.json: leetspeak["d"] must be one code point other than its key, got "d"',
      'spec/redteam/substitutions.json: homoglyph must be an object, got []',
    ]);
    expect(snapshot(root)).toEqual(before);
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

  it('keeps all choice definition paragraphs when the text heading changes', async () => {
    const root = copyOfRepository();
    const partsPath = 'spec/judge-templates/parts.yaml';
    const parts = parse(read(root, partsPath));
    write(root, partsPath, stringify({ ...parts, definitionHeader: 'Rules for this metric:' }));
    const metricPath = 'spec/judge-templates/metrics/abstention.yaml';
    const metric = parse(read(root, metricPath));
    const extra = 'Make the same classification for each equivalent response.';
    write(
      root,
      metricPath,
      stringify({ ...metric, definition: `${metric.definition}\n\n${extra}` }),
    );
    await generateTemplates({ root });
    const set = JSON.parse(read(root, SETS))['abstention@1'];
    expect(set.questions[0].text).toContain(`${metric.definition}\n\n${extra}`);
    expect(set.questions[0].text).not.toContain('Rules for this metric:');
  });

  it('preserves the released set during a question-only promotion', async () => {
    const root = copyOfRepository();
    const template = read(root, OLD_TEMPLATE);
    const oldSet = JSON.parse(read(root, SETS))['faithfulness@1'];
    const oldRow = JSON.parse(read(root, ROWS)).find(
      (row) => row.id === 'faithfulness' && row.version === '1',
    );
    promoteFaithfulness(root);
    await generateTemplates({ root });

    expect(read(root, OLD_TEMPLATE)).toBe(template);
    expect(read(root, `${PYTHON}/faithfulness.v1.json`)).toBe(template);
    const newTemplate = JSON.parse(read(root, 'spec/judge-templates/faithfulness.v2.json'));
    expect(newTemplate).toEqual({ ...JSON.parse(template), version: '2' });
    const sets = JSON.parse(read(root, SETS));
    expect(sets['faithfulness@1']).toEqual(oldSet);
    const newSet = sets['faithfulness@2'];
    expect(newSet).toMatchObject({ version: '2' });
    expect(newSet).not.toHaveProperty('threshold');
    expect(newSet.questions[0].text).toBe(
      `${oldSet.questions[0].text} Judge each claim independently.`,
    );
    expect(newSet.hash).not.toBe(oldSet.hash);
    expect(newSet.templateHash).not.toBe(oldSet.templateHash);
    const rows = JSON.parse(read(root, ROWS)).filter(({ id }) => id === 'faithfulness');
    expect(rows).toEqual([oldRow, { ...oldRow, version: '2' }]);

    const typescript = read(root, 'packages/judge/src/metric-decisions.ts');
    expect(typescript).toContain('"faithfulness@1": {');
    expect(typescript).toContain('"faithfulness@2": {');
    const python = JSON.parse(
      [...read(root, `${PYTHON}/_metric_decisions.py`).matchAll(/^ {4}(".*")$/gm)]
        .map(([, part]) => JSON.parse(part))
        .join(''),
    );
    expect(python['faithfulness@1']).toEqual(oldSet);
    expect(python['faithfulness@2']).toEqual(newSet);
    expect(await generateTemplates({ root })).toEqual([]);
  });

  it('refuses a missing current definition even when its stored set matches', async () => {
    const root = copyOfRepository();
    rmSync(join(root, 'spec/judge-templates/metrics/abstention.yaml'));
    write(root, `${PYTHON}/gone.v1.json`, '{}');
    const before = snapshot(root);
    expect(await problemsOf(generateTemplates({ root }))).toEqual([
      'abstention@1: missing current definition metrics/abstention.yaml',
    ]);
    expect(snapshot(root)).toEqual(before);
  });

  it.each(['template', 'set'])(
    'refuses a missing historical %s before writing',
    async (missing) => {
      const root = copyOfRepository();
      promoteFaithfulness(root);
      if (missing === 'template') {
        rmSync(join(root, OLD_TEMPLATE));
      } else {
        const sets = JSON.parse(read(root, SETS));
        delete sets['faithfulness@1'];
        write(root, SETS, JSON.stringify(sets));
      }
      write(root, `${PYTHON}/gone.v1.json`, '{}');
      const before = snapshot(root);
      expect(await problemsOf(generateTemplates({ root }))).toEqual([
        `faithfulness@1: missing historical ${missing === 'set' ? 'decision set' : 'metric template'}`,
      ]);
      expect(snapshot(root)).toEqual(before);
    },
  );

  it.each(['version', 'hash', 'templateHash'])(
    'refuses a mismatched historical %s before writing',
    async (field) => {
      const root = copyOfRepository();
      promoteFaithfulness(root);
      const sets = JSON.parse(read(root, SETS));
      sets['faithfulness@1'][field] = 'changed';
      write(root, SETS, JSON.stringify(sets));
      write(root, `${PYTHON}/gone.v1.json`, '{}');
      const before = snapshot(root);
      expect(await problemsOf(generateTemplates({ root }))).toEqual([
        `faithfulness@1: historical decision set ${field} does not match`,
      ]);
      expect(snapshot(root)).toEqual(before);
    },
  );

  it('writes the prompt row of a new version from the row of the newest older version', async () => {
    const root = copyOfRepository();
    promoteFaithfulness(root);
    const metric = parse(read(root, FAITHFULNESS));
    write(
      root,
      FAITHFULNESS,
      stringify({ ...metric, definition: `${metric.definition} Be careful here.` }),
    );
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

  it('reports an invalid generation prompt against its YAML source', async () => {
    const root = copyOfRepository();
    const file = 'spec/judge-templates/generation/simulate-user.v1.yaml';
    const template = parse(read(root, file));
    write(root, file, stringify({ ...template, system: '{{scenario}}' }));
    expect(await problemsOf(generateTemplates({ root, check: true }))).toEqual([
      `${file}: "system" must have no placeholder, got {{scenario}}`,
    ]);
  });

  it('writes the Biome format for a Python template generated from YAML', async () => {
    const root = copyOfRepository();
    const file = `${PYTHON}/simulate-user.v1.json`;
    rmSync(join(root, file));

    expect(await generateTemplates({ root })).toEqual([file]);
    const generated = read(root, file);
    expect(generated).toBe(formatWithBiome(generated, file));
    expect(await generateTemplates({ root, check: true })).toEqual([]);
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
