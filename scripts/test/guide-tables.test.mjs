// The tables of "what is included" in docs/guide.md name every public scorer and judge of both
// languages. `pnpm generate:templates` writes the table of metric recipes; these tests check it
// against the built-in recipes on small inputs.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as aiSdk from '../../packages/judge/src/ai-sdk.ts';
import * as anthropic from '../../packages/judge/src/anthropic.ts';
import * as embedding from '../../packages/judge/src/embedding.ts';
import * as generate from '../../packages/judge/src/generate.ts';
import * as judge from '../../packages/judge/src/index.ts';
import * as metrics from '../../packages/judge/src/metrics.ts';
import * as openai from '../../packages/judge/src/openai.ts';
import * as typesafe from '../../packages/judge/src/typesafe.ts';
import * as vision from '../../packages/judge/src/vision.ts';
import * as audio from '../../packages/scorers/src/audio.ts';
import * as scorers from '../../packages/scorers/src/index.ts';
import { recipeTable } from '../recipe-table.mjs';

const root = join(import.meta.dirname, '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

// Vite cannot load the CommonJS file that `/yaml` imports, so its functions come from the source.
const yaml = Object.fromEntries(
  [...read('packages/judge/src/node/yaml.ts').matchAll(/^export function (\w+)/gm)].map(
    ([, name]) => [name, () => {}],
  ),
);

/** Each entry of `exports` in the package of the judge, by its source. */
const subpaths = {
  '.': judge,
  './ai-sdk': aiSdk,
  './anthropic': anthropic,
  './embedding': embedding,
  './generate': generate,
  './metrics': metrics,
  './openai': openai,
  './typesafe': typesafe,
  './vision': vision,
  './yaml': yaml,
};
const guide = read('docs/guide.md');

/**
 * The names of one language in the tables of the `##` section `heading`: the first column names the
 * TypeScript one and, where it differs, the Python one.
 */
function tableNames(heading, language) {
  const section = guide.split(`\n## ${heading}\n`)[1].split('\n## ')[0];
  return section
    .split('\n')
    .filter((line) => line.startsWith('| [`'))
    .map((line) => {
      const names = [...line.split('|')[1].matchAll(/\[`([^`]+)`\]/g)].map(([, name]) => name);
      return names[language === 'python' ? names.length - 1 : 0];
    });
}

/** The functions of a module of Python: its `__all__` without the classes and type names. */
function pythonFunctions(path) {
  const all = /^__all__ = \[([^\]]*)\]/m.exec(read(path))[1];
  return [...all.matchAll(/"([a-z]\w*)"/g)].map(([, name]) => name);
}

const sorted = (names) => [...names].sort();

describe('the scorer tables of the guide', () => {
  const heading = 'Scorers: deterministic first';
  // A WAV reader, not a scorer.
  const helpers = ['parseWav', 'parse_wav'];
  const without = (names) => names.filter((name) => !helpers.includes(name));

  it('name every scorer of @evalmany/scorers and its /audio', () => {
    const exported = [scorers, audio].flatMap((module) =>
      Object.keys(module).filter((name) => typeof module[name] === 'function'),
    );
    expect(sorted(tableNames(heading, 'typescript'))).toEqual(sorted(without(exported)));
  });

  it('name every scorer of evalmany.scorers and its .audio', () => {
    const folder = 'python/scorers/src/evalmany/scorers';
    const exported = ['__init__.py', 'audio.py'].flatMap((file) =>
      pythonFunctions(`${folder}/${file}`),
    );
    expect(sorted(tableNames(heading, 'python'))).toEqual(sorted(without(exported)));
  });
});

describe('the judge table of the guide', () => {
  const heading = 'Judges for free text, with a calibration';
  // Public functions of the judge package that are no scorer or simulator, with the reason.
  const others = {
    calibrate: 'calibration',
    exportLabels: 'calibration',
    generateAttacks: 'a generator',
    generateCases: 'a generator',
    generateLabels: 'a generator',
    generateSteps: 'a generator',
    loadTemplate: 'a template reader',
    readPrompt: 'a template reader',
    readTemplate: 'a template reader',
    imagePart: 'builds evidence',
    mcpEvidence: 'builds evidence',
    mcpEvidenceOf: 'builds evidence',
    retrievalTurns: 'builds evidence',
    toolDecisions: 'builds evidence',
    aiSdkModel: 'a client',
    anthropicModel: 'a client',
    fromFunction: 'a client',
    openaiCompatible: 'a client',
    openaiDecisions: 'a client',
    openaiEmbedding: 'a client',
    openaiModel: 'a client',
    typesafeDecisions: 'a client',
    urllibTransport: 'the transport of the Python clients',
  };
  const snakeCase = (name) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

  it('names every factory of @evalmany/judge and its subpaths, except the listed others', () => {
    const { exports } = JSON.parse(read('packages/judge/package.json'));
    expect(Object.keys(exports).sort()).toEqual(
      ['./package.json', ...Object.keys(subpaths)].sort(),
    );
    // A function that starts with a capital is a class (an error), not a factory.
    const exported = Object.values(subpaths).flatMap((module) =>
      Object.keys(module).filter(
        (name) => /^[a-z]/.test(name) && typeof module[name] === 'function',
      ),
    );
    expect(sorted(tableNames(heading, 'typescript'))).toEqual(
      sorted(new Set(exported.filter((name) => !Object.hasOwn(others, name)))),
    );
  });

  it('names every factory of evalmany.judge and its modules, except the listed others', () => {
    const folder = 'python/judge/src/evalmany/judge';
    const skipped = new Set(Object.keys(others).map(snakeCase));
    const exported = readdirSync(join(root, folder))
      // metrics.py holds the metric constants only.
      .filter((file) => /^(__init__|[a-z]\w*)\.py$/.test(file) && file !== 'metrics.py')
      .flatMap((file) => pythonFunctions(`${folder}/${file}`))
      // The template constants end in their version.
      .filter((name) => !(skipped.has(name) || /_v\d+$/.test(name)));
    expect(sorted(tableNames(heading, 'python'))).toEqual(sorted(new Set(exported)));
  });
});

describe('the image recipes of the guide', () => {
  it('give the evidence that the image metric spec says', () => {
    // A row of the spec table: the metric versions, then the fields of the picker result.
    const rows = [
      ...read('spec/image-metrics.md').matchAll(/^\| (`[^|]*@1`) +\| `\{ ([^}]*) \}`/gm),
    ];
    const wanted = rows.flatMap(([, versions, fields]) =>
      [...versions.matchAll(/`([a-z-]+)@1`/g)].map(([, id]) => [id, fields.split(', ')]),
    );
    const shown = [
      ...guide.matchAll(/^\| \[`(\w+)V1`\][^|]*#image-metrics\)[^|]*\|[^|]*\|([^|]*)\|/gm),
    ].map(([, name, cell]) => [
      name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
      [...cell.matchAll(/`(\w+)`/g)].map(([, field]) => field),
    ]);
    expect(wanted).not.toEqual([]);
    expect(Object.fromEntries(shown)).toEqual(Object.fromEntries(wanted));
  });
});

describe('recipeTable', () => {
  const template = {
    id: 'faithfulness',
    description: 'Checks claims. More.',
    evidence: ['answer'],
  };

  it('refuses a recipe that no group names, so that a new one cannot be left out', () => {
    expect(() => recipeTable([{ ...template, id: 'brand-new' }], [], '')).toThrow(
      'the recipe brand-new is in no group or has no evidence',
    );
    expect(() => recipeTable([], ['brand-new-image'], '')).toThrow(
      'the recipe brand-new-image is in no group or has no evidence',
    );
  });

  it('refuses a group that names no recipe', () => {
    expect(() => recipeTable([], [], '')).toThrow('faithfulness is in a group but is no recipe');
  });

  it('refuses a recipe with no question, or with a second one beside the calibration page', () => {
    // The question of a tested recipe is on the calibration page only.
    expect(() => recipeTable([template], [], '')).toThrow(
      'the recipe faithfulness has no question here or in',
    );
    const row = '| `advice-policy` | Is it advice? | 80% | calibrated | None |';
    expect(() => recipeTable([{ ...template, id: 'advice-policy' }], [], row)).toThrow(
      'remove the question of advice-policy',
    );
  });
});
