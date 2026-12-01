import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { errorMessage } from '@trialkit/core/util';
import { BRAND } from './branding.js';
import type { Project } from './detect.js';
import { workflowPath } from './detect.js';
import { evalTemplate } from './eval-template.js';
import { updateGitignore } from './gitignore.js';
import type { Model, PackageManager, Runner, Syntax } from './options.js';
import { packageScripts } from './package-json.js';
import { ownsWorkflow, workflow, workflowStatus } from './workflow.js';

export interface Settings {
  runner: Runner;
  model: Model;
  replay: boolean;
  pm: PackageManager;
  ci: 'github' | 'none';
  syntax: Syntax;
  force: boolean;
  sha: string;
}
export interface FilePlan {
  path: string;
  display: string;
  action: 'create' | 'update' | 'unchanged' | 'conflict' | 'remove';
  before: string | undefined;
  after: string;
  detail?: string;
  workflowRemoval?: 'force' | 'manual';
  manual?: boolean;
}

function existing(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function planned(
  p: Project,
  path: string,
  before: string | undefined,
  after: string,
  update: boolean,
  force: boolean,
): FilePlan {
  let action: FilePlan['action'] = 'conflict';
  if (before === undefined) action = 'create';
  else if (before === after) action = 'unchanged';
  else if (update || force) action = 'update';
  return { path, display: relative(p.root, path).split(sep).join('/'), action, before, after };
}

function omittedWorkflow(p: Project, settings: Settings): FilePlan | undefined {
  const path = workflowPath(p);
  const before = existing(path);
  if (before === undefined) return undefined;
  const status = workflowStatus(before);
  const generated = status === 'intact' && ownsWorkflow(before, p);
  const reason =
    settings.model !== 'fake' && !settings.replay
      ? 'live model calls require a key'
      : 'CI is disabled';
  return {
    path,
    display: relative(p.root, path).split(sep).join('/'),
    action: generated && settings.force ? 'remove' : 'conflict',
    before,
    after: '',
    detail: generated
      ? `generated workflow must be removed: ${reason}`
      : `${status === 'edited' ? 'generated workflow was edited' : 'unrecognized workflow'}; remove or edit it manually: ${reason}`,
    workflowRemoval: generated ? 'force' : 'manual',
  };
}

export function scripts(
  runner: Runner,
  syntax: Syntax,
  moduleType: unknown,
): Record<string, string> {
  let command: string;
  if (runner === 'vitest') command = 'vitest run evals';
  else if (runner === 'jest') {
    const esm =
      syntax === 'mjs' ||
      syntax === 'mts' ||
      ((syntax === 'js' || syntax === 'ts') && moduleType === 'module');
    command = esm
      ? 'node --experimental-vm-modules ./node_modules/jest/bin/jest.js evals'
      : 'jest evals';
  } else command = `node --test "evals/**/*.test.${syntax}"`;
  return {
    eval: command,
    'eval:report': `${BRAND} report eval-results --out eval-results/report.html`,
  };
}

function generatedExample(text: string, syntax: Syntax): boolean {
  return (['vitest', 'jest', 'node-test'] as const).some((runner) =>
    (['fake', 'openai', 'ai-sdk'] as const).some((model) =>
      [true, false].some((replay) =>
        ['module', undefined].some(
          (moduleType) => text === evalTemplate({ runner, model, replay, syntax, moduleType }),
        ),
      ),
    ),
  );
}

function oldExamples(p: Project, settings: Settings): FilePlan[] {
  const rows: FilePlan[] = [];
  for (const syntax of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'] as const) {
    if (syntax === settings.syntax) continue;
    const path = join(p.dir, 'evals', `example.eval.test.${syntax}`);
    const before = existing(path);
    if (before === undefined) continue;
    const generated = generatedExample(before, syntax);
    rows.push({
      path,
      display: relative(p.root, path).split(sep).join('/'),
      action: generated && settings.force ? 'remove' : 'conflict',
      before,
      after: '',
      detail: generated
        ? 'retire the old generated example with --force'
        : 'old example is edited or unrecognized; remove or edit it manually',
      manual: !generated,
    });
  }
  return rows;
}

export function filePlan(p: Project, settings: Settings): FilePlan[] {
  const evalPath = join(p.dir, 'evals', `example.eval.test.${settings.syntax}`);
  const evalFile = planned(
    p,
    evalPath,
    existing(evalPath),
    evalTemplate({ ...settings, moduleType: p.packageJson['type'] }),
    false,
    settings.force,
  );
  const files = [evalFile, ...oldExamples(p, settings)];
  if (settings.ci === 'github' && (settings.model === 'fake' || settings.replay)) {
    const path = workflowPath(p);
    const before = existing(path);
    const owned = before === undefined || ownsWorkflow(before, p);
    const row = planned(
      p,
      path,
      before,
      workflow(p, settings.pm, path, settings.sha, settings.runner),
      false,
      settings.force && owned,
    );
    if (!owned) {
      row.action = 'conflict';
      row.detail = 'workflow owner is missing or different; remove or edit it manually';
      row.workflowRemoval = 'manual';
    }
    files.push(row);
  } else {
    const omitted = omittedWorkflow(p, settings);
    if (omitted) files.push(omitted);
  }
  const ignore = join(p.dir, '.gitignore');
  const ignoreBefore = existing(ignore);
  files.push(planned(p, ignore, ignoreBefore, updateGitignore(ignoreBefore), true, settings.force));
  const packagePath = join(p.dir, 'package.json');
  const result = packageScripts(
    p.packageText,
    scripts(settings.runner, settings.syntax, p.packageJson['type']),
    settings.force,
  );
  const packageFile = planned(p, packagePath, p.packageText, result.text, true, settings.force);
  if (result.conflicts.length) {
    packageFile.action = 'conflict';
    packageFile.detail = result.conflicts.join('; ');
  }
  files.push(packageFile);
  return files;
}

export function diff(file: FilePlan): string {
  const oldLines = file.before === undefined ? [] : file.before.replace(/\n$/, '').split('\n');
  const removing = file.action === 'remove' || file.workflowRemoval !== undefined;
  const newLines = removing ? [] : file.after.replace(/\n$/, '').split('\n');
  const target = removing ? '/dev/null' : `b/${file.display}`;
  return `--- ${file.before === undefined ? '/dev/null' : `a/${file.display}`}\n+++ ${target}\n@@ -1,${oldLines.length} +${removing ? 0 : 1},${newLines.length} @@\n${oldLines.map((line) => `-${line}\n`).join('')}${newLines.map((line) => `+${line}\n`).join('')}`;
}

interface StagedFile {
  temporary: string;
  destination: string;
  display: string;
}

async function cleanupStaged(staged: StagedFile[], written: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const file of staged) {
    if (written.includes(file.display)) continue;
    try {
      await unlink(file.temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') left.push(file.temporary);
    }
  }
  return left;
}

interface WriteProgress {
  current: string;
  written: string[];
  removed: string[];
}

async function validateFiles(files: readonly FilePlan[], progress: WriteProgress) {
  for (const file of files) {
    progress.current = file.display;
    let present = true;
    try {
      await lstat(file.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      present = false;
    }
    const current = present ? await readFile(file.path, 'utf8') : undefined;
    if (current !== file.before)
      throw new Error(`${file.display} changed since planning; rerun trialkit init`);
  }
}

async function commitFiles(staged: StagedFile[], removals: FilePlan[], progress: WriteProgress) {
  for (const file of removals) {
    progress.current = file.display;
    await unlink(file.path);
    progress.removed.push(file.display);
  }
  for (const file of staged) {
    progress.current = file.display;
    await rename(file.temporary, file.destination);
    progress.written.push(file.display);
  }
}

async function stageFiles(
  files: readonly FilePlan[],
  staged: StagedFile[],
  removals: FilePlan[],
  progress: WriteProgress,
) {
  for (const file of files) {
    if (file.action === 'unchanged') continue;
    progress.current = file.display;
    if (file.action === 'conflict') throw new Error(`cannot write conflict ${file.display}`);
    if (file.action === 'remove') {
      removals.push(file);
      continue;
    }
    await mkdir(dirname(file.path), { recursive: true });
    const temporary = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
    staged.push({ temporary, destination: file.path, display: file.display });
    await writeFile(temporary, file.after, { flag: 'wx' });
  }
}

/** Stage every file before making changes; remove an unsafe workflow before replacing evals. */
export async function writePlan(files: readonly FilePlan[]): Promise<void> {
  const staged: StagedFile[] = [];
  const removals: FilePlan[] = [];
  const progress: WriteProgress = { current: '', written: [], removed: [] };
  try {
    await stageFiles(files, staged, removals, progress);
    await validateFiles(files, progress);
    await commitFiles(staged, removals, progress);
  } catch (cause) {
    const left = await cleanupStaged(staged, progress.written);
    const writes = progress.written.length
      ? `; already written: ${progress.written.join(', ')}`
      : '';
    const deletes = progress.removed.length
      ? `; already removed: ${progress.removed.join(', ')}`
      : '';
    const status = writes || deletes ? `${writes}${deletes}` : '; nothing written';
    const cleanup = left.length ? `; could not remove temporary files: ${left.join(', ')}` : '';
    throw new Error(
      `init write failed for ${progress.current}${status}${cleanup}: ${errorMessage(cause)}`,
      { cause },
    );
  }
}
