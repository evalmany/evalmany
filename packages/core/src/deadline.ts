/** Private entry gate, shared by the ESM and CommonJS builds. */
export const CHECK_DISPATCH = Symbol.for('trialkit:check-dispatch');

/** A ref'd timer wakes the owner; the captured clock decides whether work is overdue. */
export function wakeDeadline(
  clock: { now(): number },
  limit: number,
  done: (now: number) => boolean,
): () => void {
  const { setTimeout: start, clearTimeout: clear } = globalThis;
  function wake(): void {
    const now = clock.now();
    if (!done(now)) timer = start.call(globalThis, wake, Math.max(1, limit - now));
  }
  let timer = start.call(globalThis, wake, Math.max(1, limit - clock.now()));
  return () => clear.call(globalThis, timer);
}
