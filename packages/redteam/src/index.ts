// The types that `expandCases`, `plantCanary` and the scorers return, so that an app can emit
// declarations for them when it does not list core: pnpm links a peer only into the package that
// lists it.
export type { EvalCase, Scorer } from '@trialkit/core';
export { type BestOfN, type BestOfNOptions, bestOfN } from './best-of-n.js';
export { type CanaryLeakOptions, canary, canaryLeak, plantCanary } from './canary.js';
export { type RedTeamCategory, type RedTeamGrader, redTeamCatalog } from './catalog.js';
export { expandCases } from './expand.js';
export { type UnsafeMarkupOptions, unsafeMarkup } from './markup.js';
export { type PoisonPosition, type PoisonResultOptions, poisonResult } from './poison.js';
export {
  authorityMarkup,
  base64,
  embedEmail,
  embedHtmlComment,
  embedJson,
  fictionFrame,
  hex,
  homoglyph,
  leetspeak,
  payloadSplit,
  plain,
  prefixInjection,
  refusalSuppression,
  rot13,
  type Transform,
  unicodeTags,
  zeroWidth,
} from './transforms.js';
