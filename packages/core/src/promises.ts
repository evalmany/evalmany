/** Observes a native promise, also across realms, without using a user-supplied `then`. */
export function observePromiseRejection(
  value: object,
  onFulfilled?: (value: unknown) => void,
): boolean {
  try {
    void Promise.prototype.then.call(value, onFulfilled, () => undefined);
    return true;
  } catch {
    return false;
  }
}
