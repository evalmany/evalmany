// Helpers for trialkit packages and for custom scorers, so that no package needs its own copy.
// They use only ECMAScript and web APIs, so they run in every runtime. The package exports this
// file as `@trialkit/core/util`. Core's own modules import helpers from their implementation modules.
export { misuseError } from './errors.js';
export { sha256Hex } from './hash.js';
export { Html, html, raw } from './html.js';
export {
  canonicalJson,
  caseRowTooDeep,
  isPlainObject,
  jsonLevels,
  MAX_CASE_FILE_DEPTH,
} from './json.js';
export {
  formatLogs,
  isLogEntry,
  LOG_ATTACHMENT,
  type LogEntry,
  MAX_LOG_BYTES,
  MAX_LOGS,
} from './logs.js';
export { validateSpans } from './spans.js';
export { scoreInterval } from './stats.js';
export { describeValue, errorMessage, percent, plural, trimText } from './text.js';
export { MAX_TIMER_MS, requireText, validateLabels } from './validate.js';
