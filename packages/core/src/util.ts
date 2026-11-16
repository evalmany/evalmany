// Helpers for trialkit packages and for custom scorers, so that no package needs its own copy.
// They use only ECMAScript and web APIs, so they run in every runtime. The package exports this
// file as `@trialkit/core/util`. It only re-exports: core's own modules import from the modules
// that implement the helpers.
export { misuseError } from './errors.js';
export { sha256Hex } from './hash.js';
export { Html, html, raw } from './html.js';
export { canonicalJson, isPlainObject, jsonLevels } from './json.js';
export {
  formatLogs,
  isLogEntry,
  LOG_ATTACHMENT,
  type LogEntry,
  MAX_LOG_BYTES,
  MAX_LOGS,
} from './logs.js';
export { validateSpans } from './spans.js';
export { describeValue, errorMessage, trimText } from './text.js';
