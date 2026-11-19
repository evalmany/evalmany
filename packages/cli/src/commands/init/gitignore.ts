function patternMatchesDirectory(pattern: string): boolean {
  let value = pattern;
  if (value.startsWith('/')) value = value.slice(1);
  if (value.endsWith('/')) value = value.slice(0, -1);
  if (value.startsWith('**/')) value = value.slice(3);
  if (value.includes('/')) return false;
  let expression = '';
  for (let i = 0; i < value.length; i++) {
    const character = value[i] ?? '';
    if (character === '*') expression += '[^/]*';
    else if (character === '?') expression += '[^/]';
    else if (character === '\\' && i + 1 < value.length) {
      i++;
      expression += (value[i] ?? '').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    } else expression += character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${expression}$`).test('eval-results');
}

/** A later matching negation re-includes the directory. */
export function ignoresResults(text: string): boolean {
  let ignored = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/(?<!\\) +$/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    const pattern = negated ? trimmed.slice(1) : trimmed;
    if (patternMatchesDirectory(pattern)) ignored = !negated;
  }
  return ignored;
}

export function updateGitignore(text: string | undefined): string {
  if (text === undefined || text === '') return 'eval-results/\n';
  if (ignoresResults(text)) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = text.endsWith('\n');
  return `${text}${finalNewline ? '' : eol}eval-results/${finalNewline ? eol : ''}`;
}
