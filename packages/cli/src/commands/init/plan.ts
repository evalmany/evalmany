import { randomUUID } from 'node:crypto';
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';
import { relative } from '@evalmany/core/internal/node';
import { errorMessage } from '@evalmany/core/util';
import { NODE_TEST_TAP_FLAGS } from '../node-test-report.js';
import { BRAND } from './branding.js';
import { decodeInitText, type Project, readInitText, workflowPath } from './detect.js';
import { evalTemplate } from './eval-template.js';
import { updateGitignore } from './gitignore.js';
import { type Model, type PackageManager, type Runner, SYNTAXES, type Syntax } from './options.js';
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
  action: 'create' | 'update' | 'unchanged' | 'kept' | 'conflict' | 'remove';
  before: string | undefined;
  after: string;
  detail?: string;
  workflowRemoval?: 'force' | 'manual';
  manual?: boolean;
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

/** The example eval. An existing one is the user's: init never replaces it, also with `--force`. */
function exampleEval(p: Project, path: string, text: string): FilePlan {
  const row = planned(p, path, readInitText(path), text, false, false);
  if (row.action !== 'conflict') return row;
  return {
    ...row,
    action: 'kept',
    after: row.before ?? '',
    detail: 'your file; delete it and run init again for a new example',
  };
}

function omittedWorkflow(p: Project, settings: Settings): FilePlan | undefined {
  const path = workflowPath(p);
  const before = readInitText(path);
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
  } else {
    command = `node -e "require('node:fs').mkdirSync('eval-results',{recursive:true})" && node --test --test-reporter=spec --test-reporter-destination=stdout ${NODE_TEST_TAP_FLAGS} "evals/**/*.test.${syntax}"`;
  }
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
  for (const syntax of SYNTAXES) {
    if (syntax === settings.syntax) continue;
    const path = join(p.dir, 'evals', `example.eval.test.${syntax}`);
    const before = readInitText(path);
    if (before === undefined) continue;
    if (settings.runner === 'jest' && (syntax === 'cjs' || syntax === 'mjs')) {
      rows.push({
        ...planned(p, path, before, before, false, false),
        action: 'kept',
        detail: 'your file; rename it to .js for default Jest 29 discovery',
      });
      continue;
    }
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
  const evalFile = exampleEval(
    p,
    evalPath,
    evalTemplate({ ...settings, moduleType: p.packageJson['type'] }),
  );
  const variants = oldExamples(p, settings);
  const kept = evalFile.action === 'create' && variants.find((row) => row.action === 'kept');
  const files = kept ? variants : [evalFile, ...variants];
  const scriptSyntax = kept ? (extname(kept.path).slice(1) as Syntax) : settings.syntax;
  if (settings.ci === 'github' && (settings.model === 'fake' || settings.replay)) {
    const path = workflowPath(p);
    const before = readInitText(path);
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
  const ignoreBefore = readInitText(ignore);
  files.push(planned(p, ignore, ignoreBefore, updateGitignore(ignoreBefore), true, settings.force));
  const packagePath = join(p.dir, 'package.json');
  const result = packageScripts(
    p.packageText,
    scripts(settings.runner, scriptSyntax, p.packageJson['type']),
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
  const source = file.before === undefined ? '/dev/null' : `a/${file.display}`;
  const limit = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < limit && oldLines[prefix] === newLines[prefix]) prefix++;
  if (prefix === oldLines.length && prefix === newLines.length) return '';

  let suffix = 0;
  while (
    suffix < limit - prefix &&
    oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]
  )
    suffix++;
  const start = Math.max(0, prefix - 3);
  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const trailing = Math.min(3, suffix);
  const range = (count: number) => `${start + Number(count > 0)},${count}`;
  const lines = [
    `--- ${source}\n+++ ${target}\n`,
    `@@ -${range(oldEnd - start + trailing)} +${range(newEnd - start + trailing)} @@\n`,
  ];
  for (let i = start; i < prefix; i++) lines.push(` ${oldLines[i]}\n`);
  for (let i = prefix; i < oldEnd; i++) lines.push(`-${oldLines[i]}\n`);
  for (let i = prefix; i < newEnd; i++) lines.push(`+${newLines[i]}\n`);
  for (let i = oldEnd; i < oldEnd + trailing; i++) lines.push(` ${oldLines[i]}\n`);
  return lines.join('');
}

interface StagedFile {
  temporary: string;
  plan: FilePlan;
  consumed: boolean;
}

async function cleanupStaged(staged: StagedFile[]) {
  const left: { file: StagedFile; cause: unknown }[] = [];
  for (const file of staged) {
    if (file.consumed) continue;
    try {
      await unlink(file.temporary);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') left.push({ file, cause });
    }
  }
  return left;
}

interface WriteProgress {
  current: string;
  written: string[];
  removed: string[];
}

function changed(file: FilePlan, cause?: unknown): Error {
  return new Error(`${file.display} changed since planning; rerun evalmany init`, { cause });
}

async function validateFile(file: FilePlan): Promise<void> {
  try {
    if (file.before === undefined) await lstat(file.path);
    else if (decodeInitText(file.path, await readFile(file.path)) === file.before) return;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    if (file.before === undefined) return;
    throw changed(file, cause);
  }
  throw changed(file);
}

async function commitFiles(staged: StagedFile[], removals: FilePlan[], progress: WriteProgress) {
  for (const file of removals) {
    progress.current = file.display;
    await validateFile(file);
    await unlink(file.path);
    progress.removed.push(file.display);
  }
  for (const draft of staged) {
    const { plan, temporary } = draft;
    progress.current = plan.display;
    if (plan.before === undefined) {
      try {
        await link(temporary, plan.path);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'EEXIST') throw changed(plan, cause);
        throw cause;
      }
    } else {
      await validateFile(plan);
      await rename(temporary, plan.path);
      draft.consumed = true;
    }
    progress.written.push(plan.display);
  }
}

async function writeDraft(handle: FileHandle, text: string): Promise<void> {
  let failure: { cause: unknown } | undefined;
  try {
    await handle.writeFile(text);
  } catch (cause) {
    failure = { cause };
  }
  try {
    await handle.close();
  } catch (cause) {
    failure ??= { cause };
  }
  if (failure) throw failure.cause;
}

async function stageFiles(
  files: readonly FilePlan[],
  staged: StagedFile[],
  removals: FilePlan[],
  progress: WriteProgress,
) {
  for (const file of files) {
    if (file.action === 'unchanged' || file.action === 'kept') continue;
    progress.current = file.display;
    if (file.action === 'conflict') throw new Error(`cannot write conflict ${file.display}`);
    if (file.action === 'remove') {
      removals.push(file);
      continue;
    }
    await mkdir(dirname(file.path), { recursive: true });
    const temporary = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx');
    staged.push({ temporary, plan: file, consumed: false });
    await writeDraft(handle, file.after);
  }
}

/** Stage every file before making changes; remove an unsafe workflow before replacing evals. */
export async function writePlan(files: readonly FilePlan[]): Promise<void> {
  const staged: StagedFile[] = [];
  const removals: FilePlan[] = [];
  const progress: WriteProgress = { current: '', written: [], removed: [] };
  let failure: { cause: unknown } | undefined;
  try {
    await stageFiles(files, staged, removals, progress);
    for (const file of files) {
      progress.current = file.display;
      await validateFile(file);
    }
    await commitFiles(staged, removals, progress);
  } catch (problem) {
    failure = { cause: problem };
  }
  const left = await cleanupStaged(staged);
  const first = left[0];
  if (!(failure || first)) return;
  const path = failure ? progress.current : first?.file.plan.display;
  const cause = failure ? failure.cause : first?.cause;
  const writes = progress.written.length ? `; already written: ${progress.written.join(', ')}` : '';
  const deletes = progress.removed.length
    ? `; already removed: ${progress.removed.join(', ')}`
    : '';
  const status = writes || deletes ? `${writes}${deletes}` : '; nothing written';
  const cleanup = first
    ? `; could not remove temporary files: ${left.map(({ file }) => file.temporary).join(', ')}`
    : '';
  throw new Error(`init write failed for ${path}${status}${cleanup}: ${errorMessage(cause)}`, {
    cause,
  });
}
