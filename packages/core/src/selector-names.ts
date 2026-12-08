/** The tests that one runner selector name stands for. */
export interface SelectedTests {
  /** What makes two tests the same case: tests with one identity are one selection. */
  readonly identity: string;
  /** How many tests the name selects. */
  readonly count: number;
}

/**
 * The names by which a runner selects tests, and what each name selects. An adapter adds every
 * test that the runner will run, then asks which selection a case's name makes. A name is
 * unusable for good once two different cases, or a test that is no case, share it.
 */
export class SelectorNames {
  readonly #entries = new Map<string, { identity: string; count: number } | null>();

  /**
   * Records a test that the runner selects by `name`. Give the case's `identity`, or `undefined`
   * for a test that is no case, which makes the name unusable.
   */
  add(name: string, identity: string | undefined): void {
    const old = this.#entries.get(name);
    if (
      identity === undefined ||
      old === null ||
      (old !== undefined && old.identity !== identity)
    ) {
      this.#entries.set(name, null);
    } else if (old === undefined) {
      this.#entries.set(name, { identity, count: 1 });
    } else {
      old.count++;
    }
  }

  /** What the name selects, or `undefined` when no test has it or it is unusable. */
  get(name: string): SelectedTests | undefined {
    return this.#entries.get(name) ?? undefined;
  }
}
