import { parseArgs } from 'node:util';
import { UsageError } from '../args.js';

export interface DoctorArgs {
  dir: string;
  /** The folder whose `*.json` files must be cassettes. */
  cassettes: string | undefined;
  format: 'text' | 'json';
}

export const DOCTOR_USAGE = `evalmany doctor [options]

  Checks the setup of a project and says what to fix: runtime and package versions, the runner
  adapter, eval-results, cassettes, the node:test report and the generated workflow.
  Each check prints ok, warn or fail. Nothing is written and no network is used.

  --dir <path>         Project folder (default: current folder).
  --cassettes <dir>    Also read every *.json file under this folder as a cassette.
  --format <format>    text (default) or json.

Exit codes: 0 no check failed (warnings are allowed); 1 a check failed; 2 invalid arguments.
`;

export function parseDoctor(argv: readonly string[]): DoctorArgs | 'help' {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      dir: { type: 'string' },
      cassettes: { type: 'string' },
      format: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return 'help';
  if (positionals.length) throw new UsageError('doctor takes no positional arguments');
  if (values.dir === '') throw new UsageError('--dir must not be empty');
  if (values.cassettes === '') throw new UsageError('--cassettes must not be empty');
  const format = values.format ?? 'text';
  if (format !== 'text' && format !== 'json')
    throw new UsageError(`--format must be text or json, got "${format}"`);
  return { dir: values.dir ?? '.', cassettes: values.cassettes, format };
}
