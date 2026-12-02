/** Limits bound tokenization, reference work and the quadratic ROUGE-L path. */
const MAX_TOKENS = 1_000;
const ECMA_WHITESPACE = new Set(
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
);

export function checkText(text: string): void {
  let length = 0;
  for (const _character of text) {
    if (++length > 10_000) throw new RangeError('lexical: text exceeds 10000 code points');
  }
}

export function checkCount(length: number): void {
  if (length > MAX_TOKENS) throw new RangeError(`lexical: text exceeds ${MAX_TOKENS} tokens`);
}

/** BLEU tokens: runs between ECMAScript whitespace. Case and punctuation stay. */
export function bleuTokens(text: string): string[] {
  checkText(text);
  return whitespaceTokens(text);
}

export function whitespaceTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length === 0) return;
    tokens.push(current);
    checkCount(tokens.length);
    current = '';
  };
  for (const character of text) {
    if (ECMA_WHITESPACE.has(character)) flush();
    else current += character;
  }
  flush();
  return tokens;
}
