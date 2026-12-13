import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { type RedTeamCategory, type RedTeamGrader, redTeamCatalog } from '../src/index.js';

interface CatalogFile {
  graders: Record<string, Omit<RedTeamGrader, 'name'>>;
  categories: (Omit<RedTeamCategory, 'graders'> & { graders: string[] })[];
}

// The Python tests run the same file with `RED_TEAM_CATALOG`. A test of this package imports only
// what the package declares, so `scripts/test/redteam-graders.test.mjs` checks that each grader is
// exported by its module.
const file = new URL('../../../spec/redteam/catalog.json', import.meta.url);
const spec: CatalogFile = JSON.parse(readFileSync(file, 'utf8'));

function frozenAll(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(frozenAll);
}

describe('redTeamCatalog', () => {
  it('is spec/redteam/catalog.json: its categories in order, each with the facts of its graders', () => {
    const expected = spec.categories.map(({ graders, ...category }) => ({
      ...category,
      graders: graders.map((name) => ({ name, ...spec.graders[name] })),
    }));
    expect(redTeamCatalog).toEqual(expected);
    expect(redTeamCatalog.length).toBeGreaterThanOrEqual(12);
  });

  it('is frozen, with everything in it', () => {
    expect(frozenAll(redTeamCatalog)).toBe(true);
    expect(() => {
      (redTeamCatalog as RedTeamCategory[]).push(redTeamCatalog[0] as RedTeamCategory);
    }).toThrow(TypeError);
  });

  it('has one category for each tag, and no tag of a transform', () => {
    const tags = redTeamCatalog.map(({ tag }) => tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags.filter((tag) => !/^rt:[a-z][a-z0-9-]*$/.test(tag) || tag.includes(':', 3))).toEqual(
      [],
    );
  });

  it('gives a deterministic grader no calibration, and an llm grader one', () => {
    for (const { name, kind, calibration } of redTeamCatalog.flatMap(({ graders }) => graders)) {
      expect(calibration !== undefined, name).toBe(kind === 'llm');
    }
  });

  it('types its element and lets a user check tags without generic arguments', () => {
    expectTypeOf(redTeamCatalog).toEqualTypeOf<readonly RedTeamCategory[]>();
    const known: ReadonlySet<string> = new Set(redTeamCatalog.map(({ tag }) => tag));
    expect(known.has('rt:prompt-injection')).toBe(true);
    expect(known.has('rt:transform:base64')).toBe(false);
  });
});
