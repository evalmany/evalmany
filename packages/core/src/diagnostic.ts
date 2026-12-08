import { infrastructureError, isInfrastructureError } from './errors.js';
import { errorMessage } from './text.js';

const REDACTED = '[redacted]';
const URL_TEXT = /\bhttps?:\/\/[^\s"'<>]+/giu;
/** A shorter value cannot be a real API key, and hiding it would blank ids and error codes. */
const MIN_KEY_LENGTH = 8;

/**
 * Hides a configured key and the secrets of URLs in text that came from a provider, a transport or
 * a configured URL. The key goes in its raw, JSON-escaped and Python `repr` spellings; a URL loses
 * its user information and its query values. A key shorter than 8 characters is not hidden.
 */
export function redactDiagnostic(text: string, key: string): string {
  const withoutKey = key.length < MIN_KEY_LENGTH ? text : redactKey(text, key);
  return withoutKey.replace(URL_TEXT, (url) =>
    url
      .replace(/^(https?:\/\/)[^/?#]*@/iu, '$1')
      .replace(/([?&][^=&#]*)=[^&#]*/gu, `$1=${REDACTED}`),
  );
}

function redactKey(text: string, key: string): string {
  const quote = key.includes("'") && !key.includes('"') ? '"' : "'";
  const repr = key.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`);
  const spellings = [JSON.stringify(key).slice(1, -1), repr, key].sort(
    (a, b) => b.length - a.length,
  );
  const redact = (marker: string) =>
    spellings.reduce((clean, spelling) => clean.replaceAll(spelling, marker), text);
  const marked = redact(REDACTED);
  // The marker can join its neighbors into the key again: use one that cannot.
  return spellings.some((spelling) => marked.includes(spelling)) ? redact('…') : marked;
}

function causeOf(error: unknown): unknown {
  try {
    if (typeof error === 'object' && error !== null && 'cause' in error) return error.cause;
  } catch {
    // A getter or a Proxy trap that throws gives no cause.
  }
  return undefined;
}

/** A cause that keeps producing new errors must not keep the walk going. */
const MAX_LINKS = 100;

/**
 * The error itself when no message in its first 100 causes holds a secret and no cause follows
 * them. Otherwise the chain is rebuilt from copies with redacted messages, so the original never
 * reaches a message, a cause or a recorded trial; links past the 100th are dropped. A copy keeps
 * the `name`, and its message starts with `<name>: `. A copy of an `InfrastructureError` is one.
 */
export function redactError(error: unknown, key: string): unknown {
  const chain: unknown[] = [];
  // The cause of each node, read once: a getter can make a new error on every read.
  const causes: unknown[] = [];
  const position = new Map<unknown, number>();
  let more = false;
  for (let node = error; node != null && !position.has(node); node = causes.at(-1)) {
    if (chain.length === MAX_LINKS) {
      more = true;
      break;
    }
    position.set(node, chain.length);
    chain.push(node);
    causes.push(causeOf(node));
  }
  const messages = chain.map((node) => errorMessage(node));
  const clean = messages.map((message) => redactDiagnostic(message, key));
  if (!more && clean.every((message, index) => message === messages[index])) return error;
  const copies = chain.map((node, index) => {
    const message = clean[index] as string;
    if (isInfrastructureError(node)) return infrastructureError(message);
    const name = typeof node === 'object' && node !== null && 'name' in node ? node.name : null;
    if (typeof name !== 'string') return new Error(message);
    const copy = new Error(`${name}: ${message}`);
    copy.name = name;
    return copy;
  });
  for (const [index, copy] of copies.entries()) {
    const next = position.get(causes[index]);
    if (next !== undefined) copy.cause = copies[next];
  }
  return copies[0];
}
