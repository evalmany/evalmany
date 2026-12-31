// What the evalmany packages share and an app has no use for. The package exports this file as
// `@evalmany/core/internal` for them alone: it has no compatibility promise, and a package that
// imports it needs the same version of core, which its peer range already asks for. It uses only
// ECMAScript and web APIs, so it runs in every runtime.
export {
  checkPcmFrames,
  MAX_PCM_BYTES,
  MAX_SPEECH_SEGMENTS,
  pcmByteView,
  pcmDurationMs,
  pcmFormat,
  readPcm16,
  speechSegmentsOf,
} from './audio-model.js';
export { misuse } from './brands.js';
export { checkTrialDispatch } from './deadline.js';
export { redactDiagnostic, redactError } from './diagnostic.js';
export { readEmbeddingVectors } from './embedding-vectors.js';
export { isMisuse, isSkipSignal } from './errors.js';
export { canonicalCases, sha256BytesHex } from './hash.js';
export { Html, html, raw } from './html.js';
export {
  caseRowTooDeep,
  configText,
  eventText,
  MAX_CASE_FILE_DEPTH,
  nestsTooDeep,
  parseJsonLine,
  plainJsonContainerKind,
  snapshotPlainEvent,
} from './json.js';
export { formatLogs, isLogEntry, LOG_ATTACHMENT, type LogEntry, MAX_LOG_BYTES } from './logs.js';
export {
  isMeteredResponseError,
  MeteredResponseError,
  readPortUsage,
  recordReplyUsage,
} from './model-usage.js';
export { observePromiseRejection } from './promises.js';
export { RUN_ATTACHMENT } from './recorder.js';
export { parseScore } from './score.js';
export { sha256Sync } from './sha256-sync.js';
export { validateSpans } from './spans.js';
export { addPassRateCase } from './stats.js';
export { percent, plural } from './text.js';
export { parseTime, requireTime } from './time.js';
export { projectUsage } from './usage.js';
export {
  labelMapKey,
  MAX_TIMER_MS,
  optionNames,
  plainResult,
  rejectUnknownKeys,
  requirePlainFunction,
  requireText,
  snapshotLabels,
  validateSignal,
} from './validate.js';
