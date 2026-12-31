import { VERSION } from '../version.js';
import { UsageError } from './args.js';
import { ACTION_COMMIT } from './init/action-commit.js';
import { BRAND } from './init/branding.js';
import {
  installedManifest,
  installedRunner,
  object,
  type Project,
  packageManager,
  project,
  readJsonFile,
  runners,
  syntax,
} from './init/detect.js';
import { costNotice, usesCommonJs } from './init/eval-template.js';
import {
  INIT_USAGE,
  type InitArgs,
  type Model,
  type PackageManager,
  parseInit,
  type Runner,
  type Syntax,
} from './init/options.js';
import { diff, type FilePlan, filePlan, writePlan } from './init/plan.js';
import { excludesSupportedReleases } from './init/runner-range.js';
import type { Io } from './output.js';
import { runManager } from './package-manager.js';

async function ask<T extends string>(
  io: Io,
  question: string,
  choices: readonly T[],
  fallback: T,
): Promise<T> {
  if (!io.prompt) return fallback;
  const value = (await io.prompt(question, choices, fallback)).trim() || fallback;
  if (!choices.includes(value as T))
    throw new UsageError(`${question}: choose ${choices.join(', ')}`);
  return value as T;
}

async function chooseRunner(p: Project, args: InitArgs, io: Io): Promise<Runner> {
  if (args.runner && args.runner !== 'pytest') return args.runner;
  const found = runners(p);
  if (found.length > 1 && !io.prompt)
    throw new UsageError('multiple runners detected; choose --runner');
  return ask(io, 'Runner', ['vitest', 'jest', 'node-test'] as const, found[0] ?? 'vitest');
}

async function chooseManager(
  p: Project,
  args: InitArgs,
  io: Io,
): Promise<{ value: PackageManager; source: string }> {
  try {
    const detected = packageManager(p, args.pm, io.launcher);
    if (args.pm || !io.prompt) return detected;
    const value = await ask(
      io,
      'Package manager',
      ['npm', 'pnpm', 'yarn', 'bun'] as const,
      detected.value,
    );
    return { value, source: value === detected.value ? detected.source : 'prompt' };
  } catch (error) {
    if (!(error instanceof UsageError && io.prompt)) throw error;
    return {
      value: await ask(io, 'Package manager', ['npm', 'pnpm', 'yarn', 'bun'] as const, 'npm'),
      source: 'prompt',
    };
  }
}

function runnerDependencies(
  declared: object,
  runner: Runner,
  version: string | undefined,
  result: string[],
): void {
  if (runner === 'vitest' && !Object.hasOwn(declared, 'vitest'))
    result.push(`vitest@^${version ?? '5.0.3'}`);
  if (runner !== 'jest') return;
  const major = version?.split('.')[0] ?? '30';
  if (!Object.hasOwn(declared, 'jest')) result.push(`jest@^${major}.0.0`);
  if (!Object.hasOwn(declared, '@jest/globals')) result.push(`@jest/globals@^${major}.0.0`);
}

const AI_SDK_COMMONJS_FLOORS = [[6, 0, 214]] as const;
const AI_SDK_COMMONJS_RANGE = `^${AI_SDK_COMMONJS_FLOORS[0].join('.')}`;

function commonJsAiSdk(p: Project, declared: unknown): void {
  const installed = installedManifest(p, 'ai');
  const version = installed === undefined ? undefined : object(readJsonFile(installed))['version'];
  const unsupported = [declared, version].find(
    (range) =>
      typeof range === 'string' && excludesSupportedReleases(range, AI_SDK_COMMONJS_FLOORS),
  );
  if (unsupported !== undefined)
    throw new Error(
      `Jest CommonJS cannot use ai ${unsupported}; use ai@${AI_SDK_COMMONJS_RANGE}, switch to ESM, or select --model openai`,
    );
}

function modelDependencies(
  declared: object,
  model: Model,
  replay: boolean,
  commonJsJest: boolean,
  result: string[],
): void {
  if (model !== 'fake' && replay) result.push(`@${BRAND}/replay@^${VERSION}`);
  if (model === 'openai' && !Object.hasOwn(declared, 'openai')) result.push('openai@^7.0.0');
  if (model === 'ai-sdk') {
    result.push(`@${BRAND}/judge@^${VERSION}`);
    if (!Object.hasOwn(declared, 'ai'))
      result.push(`ai@${commonJsJest ? AI_SDK_COMMONJS_RANGE : '^7.0.4'}`);
  }
}

function dependencies(p: Project, choice: Selections): string[] {
  const { runner, version, model, replay, detectedSyntax } = choice;
  const result = [
    `@${BRAND}/core@^${VERSION}`,
    `@${BRAND}/${runner}@^${VERSION}`,
    `${BRAND}@^${VERSION}`,
  ];
  const declared = {
    ...object(p.packageJson['dependencies']),
    ...object(p.packageJson['devDependencies']),
  };
  const commonJsJest =
    runner === 'jest' && usesCommonJs(runner, detectedSyntax.value, p.packageJson['type']);
  if (model === 'ai-sdk' && commonJsJest && Object.hasOwn(declared, 'ai')) {
    commonJsAiSdk(p, declared['ai']);
  }
  runnerDependencies(declared, runner, version, result);
  modelDependencies(declared, model, replay, commonJsJest, result);
  return result;
}

function installArgs(pm: PackageManager, packages: string[]): string[] {
  if (pm === 'npm') return ['install', '--save-dev', ...packages];
  return ['add', pm === 'pnpm' ? '--save-dev' : '--dev', ...packages];
}

async function install(io: Io, pm: PackageManager, args: string[], cwd: string): Promise<void> {
  if (io.install) return io.install(pm, args, cwd);
  const result = runManager(pm, args, cwd);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${pm} install failed (${result.status ?? result.signal})`);
}

interface Selections {
  runner: Runner;
  version: string | undefined;
  model: Model;
  replay: boolean;
  pm: { value: PackageManager; source: string };
  ci: 'github' | 'none';
  shouldInstall: boolean;
  detectedSyntax: { value: Syntax; source: string };
}

async function selections(p: Project, args: InitArgs, io: Io): Promise<Selections> {
  const runner = await chooseRunner(p, args, io);
  const version = installedRunner(p, runner);
  const model =
    args.model ?? (await ask(io, 'Model client', ['fake', 'openai', 'ai-sdk'] as const, 'fake'));
  const replay =
    args.replay ??
    (model === 'fake'
      ? true
      : (await ask(io, 'Replay model calls', ['yes', 'no'] as const, 'yes')) === 'yes');
  const pm = await chooseManager(p, args, io);
  const ci = args.ci ?? (await ask(io, 'CI', ['github', 'none'] as const, 'github'));
  const shouldInstall =
    args.install || (await ask(io, 'Install dependencies', ['yes', 'no'] as const, 'no')) === 'yes';
  return {
    runner,
    version,
    model,
    replay,
    pm,
    ci,
    shouldInstall,
    detectedSyntax: syntax(p, runner),
  };
}

function printDiff(io: Io, files: FilePlan[]): void {
  for (const file of files) {
    if (
      file.action !== 'unchanged' &&
      file.before !== file.after &&
      file.workflowRemoval !== 'manual' &&
      !file.manual
    )
      io.stdout(diff(file));
  }
}

function printPlan(
  io: Io,
  choice: Selections,
  files: FilePlan[],
  commandArgs: string[],
  dryRun: boolean,
): number {
  const { pm, runner, version, detectedSyntax, ci, model, replay } = choice;
  io.stdout(
    `Detected: ${pm.value} (${pm.source}), ${runner}${version ? ` ${version} (installed)` : ''}, ${detectedSyntax.value} (${detectedSyntax.source})\n`,
  );
  if (ci === 'github' && model !== 'fake' && !replay && !files.some((file) => file.workflowRemoval))
    io.stdout('No workflow: live model calls require a key.\n');
  for (const file of files)
    io.stdout(`${file.action.padEnd(9)} ${file.display}${file.detail ? `  ${file.detail}` : ''}\n`);
  io.stdout(`install   ${pm.value} ${commandArgs.join(' ')}\n`);
  if (model !== 'fake') io.stdout(`${costNotice(model, replay)}\n`);
  io.stdout('Docs for coding agents: https://evalmany.com/llms.txt\n');
  if (dryRun) {
    printDiff(io, files);
    io.stdout('Dry run: nothing written.\n');
  }
  const conflicts = files.filter((file) => file.action === 'conflict');
  if (conflicts.length) {
    const manual = conflicts.find((file) => file.manual);
    let hint = 'Run again with --force to replace them.';
    if (manual) hint = `Remove or edit ${manual.display} manually.`;
    if (conflicts.some((file) => file.workflowRemoval === 'manual'))
      hint = 'Remove or edit the workflow manually.';
    io.stderr(`${BRAND}: ${conflicts.length} conflict(s); nothing written. ${hint}\n`);
    return 1;
  }
  return 0;
}

/** The choices, the planned files and the install arguments: what `init` would do now. */
export async function planInit(p: Project, args: InitArgs, supplied: Io) {
  const io: Io = { ...supplied };
  if (args.yes) delete io.prompt;
  const choice = await selections(p, args, io);
  const { runner, model, replay, pm, ci, detectedSyntax } = choice;
  const files = filePlan(p, {
    runner,
    model,
    replay,
    pm: pm.value,
    ci,
    syntax: detectedSyntax.value,
    force: args.force,
    sha: io.actionCommit ?? ACTION_COMMIT,
  });
  const commandArgs = installArgs(pm.value, dependencies(p, choice));
  return { choice, files, commandArgs };
}

async function init(args: InitArgs, io: Io): Promise<number> {
  if (args.runner === 'pytest')
    throw new UsageError('pytest uses the Python CLI: run uvx evalmany init');
  const p = project(args.dir);
  const { choice, files, commandArgs } = await planInit(p, args, io);
  const status = printPlan(io, choice, files, commandArgs, args.dryRun);
  if (status !== 0 || args.dryRun) return status;
  await writePlan(files);
  for (const file of files) {
    if (file.action === 'remove') io.stdout(`removed   ${file.display}\n`);
  }
  if (choice.shouldInstall) await install(io, choice.pm.value, commandArgs, p.dir);
  else io.stdout(`Next: run the install command above, then ${choice.pm.value} run eval\n`);
  return 0;
}

/** Runs `init` with the arguments after its name. */
export async function initCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseInit(argv);
  if (args === 'help') {
    io.stdout(INIT_USAGE);
    return 0;
  }
  return init(args, io);
}
