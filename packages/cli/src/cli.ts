import { errorMessage } from '@evalmany/core/util';
import { parse, USAGE, UsageError } from './commands/args.js';
import { casesCommand } from './commands/cases.js';
import { compare } from './commands/compare.js';
import { doctorCommand } from './commands/doctor.js';
import { initCommand } from './commands/init.js';
import type { Io } from './commands/output.js';
import { replayEvals } from './commands/replay.js';
import { checkReplay } from './commands/replay-check.js';
import { report } from './commands/report.js';
import { writeSummary } from './commands/summary.js';
import { why } from './commands/why.js';
import { ConfigAmbiguityError } from './model/config.js';
import { UnsafeCount } from './model/counts.js';
import { CaseSampleError } from './model/sampling.js';
import { FisherLimitError } from './model/stats.js';
import { PassKLimitError } from './rates.js';
import { VERSION } from './version.js';

const processIo: Io = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

/** Runs the command line with the arguments after the program name. Returns the exit code. */
export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  try {
    if (argv[0] === '_write-summary') return await writeSummary(argv.slice(1), io);
    if (argv[0] === '_check-replay') return await checkReplay(argv.slice(1), io);
    if (argv[0] === '_replay') return await replayEvals(argv.slice(1), io);
    if (argv[0] === 'cases') return await casesCommand(argv.slice(1), io);
    if (argv[0] === 'init') return await initCommand(argv.slice(1), io);
    if (argv[0] === 'doctor') return await doctorCommand(argv.slice(1), io);
    const workflowArgs = argv[0] === '_compare-workflow' ? argv.slice() : undefined;
    if (workflowArgs) workflowArgs[0] = 'compare';
    const args = parse(workflowArgs ?? argv);
    if (args === 'help') {
      io.stdout(USAGE);
      return 0;
    }
    if (args === 'version') {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    if (args.command === 'why') return await why(args, io);
    if (args.command === 'report') return await report(args, io);
    return await compare(args, io, workflowArgs !== undefined);
  } catch (error) {
    return commandError(error, argv, io);
  }
}

function commandError(error: unknown, argv: readonly string[], io: Io): number {
  if (
    error instanceof UnsafeCount ||
    error instanceof FisherLimitError ||
    error instanceof PassKLimitError
  ) {
    const context = error.context ? `${error.context}: ` : '';
    io.stderr(`evalmany ${argv[0]}: ${context}${error.message}\n`);
    return 2;
  }
  if (
    error instanceof UsageError ||
    error instanceof ConfigAmbiguityError ||
    error instanceof CaseSampleError ||
    isParseArgsError(error)
  ) {
    io.stderr(
      `evalmany: ${parseArgsMessage(error)}\n${argv.length === 0 ? `\n${USAGE}` : 'Run "evalmany --help" for usage.\n'}`,
    );
    return 2;
  }
  io.stderr(`evalmany: ${errorMessage(error)}\n`);
  return 1;
}

/** `parseArgs` adds hints that change between Node versions; the Python CLI says it in one sentence. */
function parseArgsMessage({ message }: Error): string {
  // Node keeps the text after `=` in the name of an unknown option such as `--=value`.
  const unknown = /^Unknown option '([^']+)'/.exec(message);
  if (unknown) return `Unknown option '${(unknown[1] ?? '').split('=')[0]}'`;
  const option =
    /^Option '(?:-\w, )?(--[^' ]+?)(?: <value>)?' (argument missing|argument is ambiguous|does not take an argument)/.exec(
      message,
    );
  if (!option) return message;
  return `Option '${option[1]}' ${option[2] === 'does not take an argument' ? option[2] : 'argument missing'}`;
}

/** The errors that `parseArgs` throws for unknown options and missing values. */
function isParseArgsError(error: unknown): error is Error {
  return (
    error instanceof TypeError &&
    String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS_')
  );
}
