import { statSync } from 'node:fs';
import { UsageError } from './args.js';
import { checkCassettes } from './doctor/cassettes.js';
import { type Check, renderChecks, worst } from './doctor/check.js';
import { checkAdapter, checkPackages, checkRuntime } from './doctor/environment.js';
import { DOCTOR_USAGE, type DoctorArgs, parseDoctor } from './doctor/options.js';
import { checkGitignore, checkResults } from './doctor/results.js';
import { checkNodeTestReport, checkWorkflow } from './doctor/setup.js';
import { project } from './init/detect.js';
import { type Io, toJson } from './output.js';

function requireFolder(option: string, path: string): void {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
    throw new UsageError(`${option} must be a folder, got ${JSON.stringify(path)}`);
}

/** Runs the checks in the order of `spec/cli.md`. Returns 1 when one fails. */
async function doctor(args: DoctorArgs, io: Io): Promise<number> {
  requireFolder('--dir', args.dir);
  if (args.cassettes !== undefined) requireFolder('--cassettes', args.cassettes);
  const p = project(args.dir);
  const found: (Check | undefined)[] = [
    checkRuntime(),
    checkPackages(p),
    checkAdapter(p),
    await checkResults(p),
    checkGitignore(p),
    args.cassettes === undefined ? undefined : await checkCassettes(args.cassettes),
    checkNodeTestReport(p),
    await checkWorkflow(p, args.dir, io),
  ];
  const checks = found.filter((check) => check !== undefined);
  io.stdout(
    args.format === 'json' ? toJson({ status: worst(checks), checks }) : renderChecks(checks),
  );
  return worst(checks) === 'fail' ? 1 : 0;
}

/** Runs `doctor` with the arguments after its name. */
export async function doctorCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseDoctor(argv);
  if (args === 'help') {
    io.stdout(DOCTOR_USAGE);
    return 0;
  }
  return doctor(args, io);
}
