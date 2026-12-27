import type {
  DecisionClient as CoreDecisionClient,
  EvalCase as CoreEvalCase,
  Interval as CoreInterval,
  Scorer as CoreScorer,
  Span as CoreSpan,
  TokenUsage as CoreTokenUsage,
} from '@evalmany/core';
import { expectTypeOf, it } from 'vitest';
import type {
  EvalCase as GeneratedEvalCase,
  TokenUsage as GeneratedTokenUsage,
} from '../src/generate.js';
import type { Interval, Scorer, Span } from '../src/index.js';
import type { DecisionClient as OpenaiDecisionClient } from '../src/openai.js';
import type { DecisionClient as TypesafeDecisionClient } from '../src/typesafe.js';

// @evalmany/core is a peer, so pnpm does not link it into an app that does not list it. `tsc` then
// writes the declaration of a judge that the app exports only if it can name `Scorer` through this
// package (otherwise TS2883). `tsc` checks this file: it does not compile without the export. The
// install test of scripts/verify-packages.mjs emits such a declaration from the packed tarball.
it('exports the type Scorer of @evalmany/core', () => {
  expectTypeOf<Scorer<string, number, boolean>>().toEqualTypeOf<
    CoreScorer<string, number, boolean>
  >();
});

// `ToolDecision` has `spans`, a list of `Span` of core: an app that exports the result of
// `toolDecisions` names `Span` through this package, for the same reason.
it('exports the type Span of @evalmany/core', () => {
  expectTypeOf<Span>().toEqualTypeOf<CoreSpan>();
});

// `CalibrationReport` has `agreementInterval`, an `Interval` of core: an app that exports the
// result of `calibrate` names `Interval` through this package, for the same reason.
it('exports the type Interval of @evalmany/core', () => {
  expectTypeOf<Interval>().toEqualTypeOf<CoreInterval>();
});

// The same holds for `generateCases`, which takes and returns types of core: an app that exports a
// function that returns the rows names `EvalCase` through `@evalmany/judge/generate`. The install
// test emits such a declaration from the packed tarball.
it('exports the types EvalCase and TokenUsage of @evalmany/core from the generate subpath', () => {
  expectTypeOf<GeneratedEvalCase<string, number>>().toEqualTypeOf<CoreEvalCase<string, number>>();
  expectTypeOf<GeneratedTokenUsage>().toEqualTypeOf<CoreTokenUsage>();
});

it('exports the decision port type from both client subpaths', () => {
  expectTypeOf<OpenaiDecisionClient>().toEqualTypeOf<CoreDecisionClient>();
  expectTypeOf<TypesafeDecisionClient>().toEqualTypeOf<CoreDecisionClient>();
});
