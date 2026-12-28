import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { relative } from '@evalmany/core/internal/node';
import { fileWarnings, readProjected } from '../../read/projected.js';
import type { Project } from '../init/detect.js';
import { type Check, count, listed, passed, problem } from './check.js';

/** `eval-results/` exists, and the history reader reads each file in it. */
export async function checkResults(p: Project): Promise<Check> {
  const folder = join(p.dir, 'eval-results');
  const info = await stat(folder).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === 'ENOENT') return undefined;
    throw cause;
  });
  if (!info)
    return problem(
      'warn',
      'results',
      'no eval-results folder here',
      'run your evals, for example npm run eval',
    );
  if (!info.isDirectory())
    return problem(
      'fail',
      'results',
      'eval-results is not a folder',
      'move that file away, then run your evals',
    );
  let runs = 0;
  let files = 0;
  const broken: string[] = [];
  const skipped: string[] = [];
  for await (const [{ file, runs: found, problems, status }] of readProjected([folder])) {
    files++;
    runs += found.length;
    const name = relative(p.dir, file).split(sep).join('/');
    if (status === 'unreadable' || status === 'unusable')
      broken.push(`${name} is ${status}: ${problems[0]?.reason ?? 'no reason recorded'}`);
    else skipped.push(...fileWarnings(name, problems));
  }
  if (broken.length > 0)
    return problem(
      'fail',
      'results',
      listed(broken),
      'repair or delete the files above; evalmany report cannot use them',
    );
  if (files === 0)
    return problem(
      'warn',
      'results',
      'no .jsonl file in eval-results',
      'run your evals, for example npm run eval',
    );
  if (skipped.length > 0)
    return problem(
      'warn',
      'results',
      listed(skipped),
      'repair or delete the lines above; evalmany report skips them',
    );
  return passed('results', `${count(runs, 'run')} in ${count(files, 'file')}`);
}

/** Git's own answer: is the `eval-results/` folder itself ignored? Without Git, it cannot tell. */
export function checkGitignore(p: Project): Check {
  const { status, error } = spawnSync('git', ['check-ignore', '-q', '--', 'eval-results/'], {
    cwd: p.dir,
    stdio: 'ignore',
  });
  if (status === 0) return passed('gitignore', 'eval-results/ is ignored by git');
  if (status === 1)
    return problem(
      'warn',
      'gitignore',
      'eval-results/ is not ignored by git',
      'add eval-results/ to .gitignore',
    );
  return problem(
    'warn',
    'gitignore',
    error
      ? 'cannot tell whether eval-results/ is ignored: Git is not installed'
      : 'cannot tell whether eval-results/ is ignored: Git could not check this folder (is it in a Git repository?)',
    'install Git and run this in a Git repository, or check .gitignore by hand',
  );
}
