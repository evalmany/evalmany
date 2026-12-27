import type { Scorer as CoreScorer } from '@evalmany/core';
import { expectTypeOf, it } from 'vitest';
import type { Scorer } from '../src/index.js';

// @evalmany/core is a peer, so pnpm does not link it into an app that does not list it. `tsc` then
// writes the declaration of a scorer that the app exports only if it can name `Scorer` through this
// package (otherwise TS2883). `tsc` checks this file: it does not compile without the export. The
// install test of scripts/verify-packages.mjs emits such a declaration from the packed tarball.
it('exports the type Scorer of @evalmany/core', () => {
  expectTypeOf<Scorer<string, number, boolean>>().toEqualTypeOf<
    CoreScorer<string, number, boolean>
  >();
});
