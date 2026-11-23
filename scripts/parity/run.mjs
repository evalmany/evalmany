// The loop of `scripts/parity.mjs`: it runs the properties that a part of a name selects, and
// says what each one did. A failure prints the seed and the smallest case that fast-check found.
import fc from 'fast-check';
import { show } from './wire.mjs';

/** Runs one property. Returns the number of cases that it ran, or `undefined` when it failed. */
async function check({ name, runs, seed, arbitrary, predicate }, log) {
  const started = performance.now();
  const outcome = await fc.check(fc.asyncProperty(arbitrary, predicate), { numRuns: runs, seed });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (!outcome.failed) {
    log(`✓ ${name}: ${outcome.numRuns} cases (${seconds} s)`);
    return outcome.numRuns;
  }
  log(`✗ ${name}: failed at case ${outcome.numRuns} of ${runs} (seed ${seed})`);
  log(`  the smallest case: ${show(outcome.counterexample?.[0])}`);
  log(`  ${String(outcome.errorInstance?.message ?? outcome.error).replaceAll('\n', '\n  ')}`);
  return undefined;
}

/**
 * Runs the `properties` that have one of `parts` in their name (all of them when `parts` is empty),
 * one after the other. Returns true when at least one ran and every one passed. A run that selects
 * nothing does not pass.
 */
export async function runProperties(properties, { parts = [], log = console.log } = {}) {
  const started = performance.now();
  const selected = properties.filter(
    ({ name }) => parts.length === 0 || parts.some((part) => name.includes(part)),
  );
  if (selected.length === 0) {
    log(`✗ parity: no property has ${JSON.stringify(parts)} in its name`);
    return false;
  }
  let cases = 0;
  let failed = 0;
  for (const property of selected) {
    const ran = await check(property, log);
    cases += ran ?? 0;
    failed += ran === undefined ? 1 : 0;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  log(
    failed === 0
      ? `✓ parity: ${selected.length} properties, ${cases} cases in ${seconds} s`
      : `✗ parity: ${failed} of ${selected.length} properties failed (${seconds} s)`,
  );
  return failed === 0;
}
