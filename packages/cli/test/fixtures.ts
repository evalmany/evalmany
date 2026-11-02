import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';

/**
 * The limit of a hook that builds a fixture. Vitest stops a hook after 10 s. A fixture is up to 50
 * runs of `runEval` that write files one after the other, because the fake clock is global. That
 * takes about 1 s, and more than 10 s on a CI core that other jobs share. The limit ends a hang; it
 * does not bound the work.
 */
export const FIXTURE_LIMIT_MS = 120_000;

/**
 * Makes a temporary directory before the tests of a file, calls `build` with it, and removes it
 * after them. A hook that times out leaves `build` running, so the removal waits for it: a file
 * that is still being written would fail the removal with ENOTEMPTY and hide the timeout.
 */
export function useFixtures(prefix: string, build: (dir: string) => Promise<void>): void {
  let dir: string | undefined;
  let building: Promise<void> | undefined;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), prefix));
    building = build(dir);
    await building;
  }, FIXTURE_LIMIT_MS);
  afterAll(async () => {
    // The hook has reported a failure of `build` already.
    await building?.catch(() => undefined);
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, FIXTURE_LIMIT_MS);
}
