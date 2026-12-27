import { parseArgs } from 'node:util';
import { UsageError } from '../args.js';

export type Runner = 'vitest' | 'jest' | 'node-test';
export type Model = 'fake' | 'openai' | 'ai-sdk';
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export const SYNTAXES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'] as const;
export type Syntax = (typeof SYNTAXES)[number];

export interface InitArgs {
  dir: string;
  runner?: Runner | 'pytest';
  model?: Model;
  replay?: boolean;
  pm?: PackageManager;
  ci?: 'github' | 'none';
  install: boolean;
  dryRun: boolean;
  force: boolean;
  yes: boolean;
}

export const INIT_USAGE = `evalmany init [options]

  --dir <path>           Project folder (default: current folder).
  --runner <name>        vitest, jest, node-test or pytest.
  --model <client>       fake, openai or ai-sdk (default: fake).
  --replay, --no-replay  Record and replay real model calls (default: replay).
  --pm <name>            npm, pnpm, yarn or bun.
  --ci <name>            github or none (default: github).
  --install              Install dependencies.
  --dry-run              Print the plan and diff; write nothing.
  --force                Replace conflicting files and scripts.
  --yes                  Ask nothing.

Exit codes: 0 written or unchanged; 1 conflict or error; 2 invalid arguments.
`;

function choice<T extends string>(
  name: string,
  value: string | undefined,
  choices: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (!choices.includes(value as T))
    throw new UsageError(`--${name} must be ${choices.join(', ')}, got "${value}"`);
  return value as T;
}

export function parseInit(argv: readonly string[]): InitArgs | 'help' {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      dir: { type: 'string' },
      runner: { type: 'string' },
      model: { type: 'string' },
      replay: { type: 'boolean' },
      'no-replay': { type: 'boolean' },
      pm: { type: 'string' },
      ci: { type: 'string' },
      install: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return 'help';
  if (positionals.length) throw new UsageError('init takes no positional arguments');
  if (values.replay && values['no-replay'])
    throw new UsageError('--replay and --no-replay cannot be used together');
  if (values.dir === '') throw new UsageError('--dir must not be empty');
  const runner = choice('runner', values.runner, [
    'vitest',
    'jest',
    'node-test',
    'pytest',
  ] as const);
  const model = choice('model', values.model, ['fake', 'openai', 'ai-sdk'] as const);
  const pm = choice('pm', values.pm, ['npm', 'pnpm', 'yarn', 'bun'] as const);
  const ci = choice('ci', values.ci, ['github', 'none'] as const);
  return {
    dir: values.dir ?? '.',
    ...(runner && { runner }),
    ...(model && { model }),
    ...(pm && { pm }),
    ...(ci && { ci }),
    ...(values.replay && { replay: true }),
    ...(values['no-replay'] && { replay: false }),
    install: values.install === true,
    dryRun: values['dry-run'] === true,
    force: values.force === true,
    yes: values.yes === true,
  };
}
