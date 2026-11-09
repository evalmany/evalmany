import type {
  EvalCase as CoreEvalCase,
  Scorer as CoreScorer,
  TokenUsage as CoreTokenUsage,
} from '@trialkit/core';
import { expectTypeOf, it } from 'vitest';
import type {
  EvalCase as GeneratedEvalCase,
  TokenUsage as GeneratedTokenUsage,
} from '../src/generate.js';
import type { Scorer } from '../src/index.js';

// @trialkit/core is a peer, so pnpm does not link it into an app that does not list it. `tsc` then
// writes the declaration of a judge that the app exports only if it can name `Scorer` through this
// package (otherwise TS2883). `tsc` checks this file: it does not compile without the export. The
// install test of scripts/verify-packages.mjs emits such a declaration from the packed tarball.
it('exports the type Scorer of @trialkit/core', () => {
  expectTypeOf<Scorer<string, number, boolean>>().toEqualTypeOf<
    CoreScorer<string, number, boolean>
  >();
});

// The same holds for `generateCases`, which takes and returns types of core: an app that exports a
// function that returns the rows names `EvalCase` through `@trialkit/judge/generate`. The install
// test emits such a declaration from the packed tarball.
it('exports the types EvalCase and TokenUsage of @trialkit/core from the generate subpath', () => {
  expectTypeOf<GeneratedEvalCase<string, number>>().toEqualTypeOf<CoreEvalCase<string, number>>();
  expectTypeOf<GeneratedTokenUsage>().toEqualTypeOf<CoreTokenUsage>();
});
