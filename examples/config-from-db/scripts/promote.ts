// Asks whether a candidate config may replace the production config. It runs the eval on both,
// records both runs with their config, and lets `trialkit compare --fail-on-regression` decide.
// The exit code is the decision: 0 promotes, anything else does not. The script never writes to the
// database: it prints the update that it would make.
//
//   node scripts/promote.ts candidate           replay: the cassette answers. No network, no key, no fee.
//   node scripts/promote.ts candidate --live    live: real calls. Needs OPENROUTER_API_KEY. Costs money.
//   node scripts/promote.ts candidate --record  live, and each reply goes into `cassette.json`. The
//                                               record of each run goes into `history/`. Costs money.
//
// Needs Node.js 22.18 or later: it runs TypeScript directly.
import { consoleReporter } from '@trialkit/core';
import type { Mode } from '../openrouter.ts';
import { checkPromotion, describeDecision, type Promotion } from '../promote.ts';

const MODES = new Map<string | undefined, Mode>([
  [undefined, 'replay'],
  ['--live', 'live'],
  ['--record', 'record'],
]);
const [candidate, flag, ...extra] = process.argv.slice(2);
const mode = MODES.get(flag);
if (candidate === undefined || mode === undefined || extra.length > 0) {
  console.error('usage: node scripts/promote.ts <candidate> [--live | --record]');
  process.exit(2);
}

let promotion: Promotion;
try {
  promotion = await checkPromotion(candidate, mode, [consoleReporter()]);
} catch (error) {
  // A mistake of the caller (a row that does not exist, a missing key) needs its message, not a stack.
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
const { status, stdout, stderr, runs } = promotion;
process.stdout.write(stdout);
process.stderr.write(stderr);
console.log(`\n${describeDecision(candidate, status, runs[1].configHash)}`);
process.exitCode = status;
