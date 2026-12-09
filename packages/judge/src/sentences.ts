import { trimText } from '@trialkit/core/util';

const LINE_BREAK = /\r\n|\r|\n/;
const TERMINATORS = '.!?';
const CLOSERS = '"\'’”)]';
const MARKER = /^(?:[0-9]+|[A-Za-z])$/;

/** Where the terminator that starts at `from` ends, and where the text after its spaces starts. */
function terminatorEnd(line: string, from: number): { end: number; next: number } {
  let end = from + 1;
  while (end < line.length && TERMINATORS.includes(line.charAt(end))) end++;
  while (end < line.length && CLOSERS.includes(line.charAt(end))) end++;
  let next = end;
  while (next < line.length && (line.charAt(next) === ' ' || line.charAt(next) === '\t')) next++;
  return { end, next };
}

/** A terminator ends a sentence at the end of the line, or before spaces and a character that is no `a`-`z` or digit. */
function endsSentence(line: string, end: number, next: number): boolean {
  if (next === line.length) return true;
  const after = line.charAt(next);
  return next > end && !(after >= 'a' && after <= 'z') && !(after >= '0' && after <= '9');
}

function sentencesOfLine(line: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let i = 0;
  while (i < line.length) {
    if (!TERMINATORS.includes(line.charAt(i))) {
      i++;
      continue;
    }
    const { end, next } = terminatorEnd(line, i);
    // A list marker (`1.`, `a.`) or an initial (`J.`) is no sentence.
    if (endsSentence(line, end, next) && !MARKER.test(trimText(line.slice(start, i)))) {
      sentences.push(line.slice(start, end));
      start = next;
    }
    i = end;
  }
  sentences.push(line.slice(start));
  return sentences;
}

/** The nonblank sentences of `text`, trimmed, in order (spec/decisions.md#sentences). */
export function splitSentences(text: string): string[] {
  return text
    .split(LINE_BREAK)
    .flatMap(sentencesOfLine)
    .map(trimText)
    .filter((sentence) => sentence !== '');
}
