// `pnpm compare`: the undefended Pip is the base, the defended Pip is the head. The exit status is
// the one of `trialkit compare --fail-on-regression`: 0 when the defense did not make anything worse.
import { compareDefenses } from '../src/compare.ts';

const { status, stdout } = await compareDefenses('undefended', 'defended');
process.stdout.write(stdout);
process.exitCode = status;
