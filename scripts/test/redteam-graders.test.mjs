// Each grader that the red-team catalog names is an export of the module that the catalog names, as
// an app imports it: from the built package in TypeScript, and from the installed one in Python.
// A package test cannot check this. `@evalmany/redteam` does not declare `@evalmany/judge` or
// `@evalmany/scorers`, and the tests of a package import only what the package declares. This
// repository has all packages. Run `pnpm build` and `uv sync` first.
import { join } from 'node:path';
import { redTeamCatalog } from '@evalmany/redteam';
import { describe, expect, it } from 'vitest';
import { execFile } from '../child-process.mjs';

const root = join(import.meta.dirname, '..', '..');

/** Each grader once: a grader that scores two categories is in the list of both. */
const graders = [
  ...new Map(
    redTeamCatalog.flatMap((category) => category.graders).map((grader) => [grader.name, grader]),
  ).values(),
];

/** A metric is an object with a template. A deterministic grader is a function that makes a scorer. */
function kindOf(exported) {
  if (typeof exported === 'function') return 'deterministic';
  return typeof exported?.template?.id === 'string' ? 'llm' : undefined;
}

/** The same check in Python, on stdin: one line for each grader that is not what the catalog says. */
const PYTHON_CHECK = `
import importlib

from evalmany.judge import Metric
from evalmany.redteam import RED_TEAM_CATALOG

graders = {grader.name: grader for category in RED_TEAM_CATALOG for grader in category.graders}
for grader in graders.values():
    exported = getattr(importlib.import_module(grader.module), grader.name, None)
    kind = "llm" if isinstance(exported, Metric) else "deterministic" if callable(exported) else None
    if kind != grader.kind:
        print(f"{grader.module}.{grader.name} is {kind or 'missing'}, the catalog says {grader.kind}")
`;

describe('the graders of the red-team catalog', () => {
  it.each(graders)('$name is a $kind grader of $module', async ({ name, module, kind }) => {
    const exported = (await import(module))[name];

    expect(kindOf(exported), `${module}.${name}`).toBe(kind);
  });

  it('are in the Python modules, each of its kind', () => {
    const output = execFile('uv', ['run', '--no-sync', 'python', '-'], {
      cwd: root,
      input: PYTHON_CHECK,
      encoding: 'utf8',
    });

    expect(output.split(/\r?\n/).filter(Boolean)).toEqual([]);
  });
});
