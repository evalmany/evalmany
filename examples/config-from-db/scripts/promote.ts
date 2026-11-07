// Exit code 0 promotes. Any other code does not. The script prints the update and does not write the database.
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
