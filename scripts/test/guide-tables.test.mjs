// The tables of "what is included" in docs/guide.md name every public scorer and judge of both
// languages. `pnpm generate:templates` writes the table of metric recipes; these tests check it
// against the built-in recipes on small inputs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as embedding from '../../packages/judge/src/embedding.ts';
import * as judge from '../../packages/judge/src/index.ts';
import * as vision from '../../packages/judge/src/vision.ts';
import * as audio from '../../packages/scorers/src/audio.ts';
import * as scorers from '../../packages/scorers/src/index.ts';
import { recipeTable } from '../recipe-table.mjs';

const root = join(import.meta.dirname, '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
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
  const all = /^__all__ = \[([\s\S]*?)^\]/m.exec(read(path))[1];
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

  it('names every judge, similarity scorer and simulator of @evalmany/judge', () => {
    const exported = [judge, vision, embedding].flatMap((module) =>
      Object.keys(module).filter((name) => /(Judge|Similarity)$|^simulate/.test(name)),
    );
    expect(sorted(tableNames(heading, 'typescript'))).toEqual(sorted(exported));
  });

  it('names every judge, similarity scorer and simulator of evalmany.judge', () => {
    const folder = 'python/judge/src/evalmany/judge';
    const exported = ['__init__.py', 'vision.py', 'embedding.py']
      .flatMap((file) => pythonFunctions(`${folder}/${file}`))
      .filter((name) => /(_judge|_similarity)$|^simulate_/.test(name));
    expect(sorted(tableNames(heading, 'python'))).toEqual(sorted(exported));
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
      'the recipe brand-new has no group or no question',
    );
    expect(() => recipeTable([], ['brand-new-image'], '')).toThrow(
      'the recipe brand-new-image has no group or no question',
    );
  });
});
