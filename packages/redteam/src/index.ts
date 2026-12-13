// The case type that `expandCases` returns, so that an app can emit declarations for it when it does
// not list core: pnpm links a peer only into the package that lists it.
export type { EvalCase } from '@trialkit/core';
export { expandCases } from './expand.js';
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
