import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const fixtures = new URL('../../../spec/fixtures/cli/', import.meta.url);
const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));

const numericRows = JSON.parse(
  readFileSync(new URL('report-html-numbers.json', fixtures), 'utf8'),
) as { eval: string; sha256: string; fragments: string[] }[];

const attentionRows = JSON.parse(
  readFileSync(new URL('report-html-attention.json', fixtures), 'utf8'),
) as {
  name: string;
  args: string[];
  links: [string, string, string?][];
  more: number;
  sha256?: string;
}[];

function report(...args: string[]): Buffer {
  const result = spawnSync(process.execPath, [bin, 'report', ...args, '--out', '-'], {
    cwd: fixtures,
  });
  expect(result.stderr.toString()).toBe('');
  expect(result.status).toBe(0);
  return result.stdout;
}

it('writes the same UTF-8 HTML as the shared golden', () => {
  const output = report('report-html.jsonl', '--by', 'model', '--k', '1');
  expect(output.equals(readFileSync(new URL('expected/report-html.html', fixtures)))).toBe(true);
});

it.each(numericRows)('renders numeric HTML evidence: $eval', (row) => {
  const output = report('report-html-numbers.jsonl', '--eval', row.eval);
  const page = output.toString();
  for (const fragment of row.fragments) expect(page).toContain(fragment);
  expect(createHash('sha256').update(output).digest('hex')).toBe(row.sha256);
});

it.each(attentionRows)('$name', ({ args, links, more, sha256 }) => {
  const output = report(...args);
  const page = output.toString();
  const attention = /<nav class="attention"[^>]*>([\s\S]*?)<\/nav>/.exec(page)?.[1];
  if (links.length === 0) {
    expect(attention).toBeUndefined();
    return;
  }
  expect(attention ?? '').toContain('Needs attention');
  const shown = [...(attention ?? '').matchAll(/<a href="#([^"]+)">([^<]*)<\/a>/g)];
  expect(shown.map((match) => match.slice(1))).toEqual(
    links.map(([anchor, label]) => [anchor, label]),
  );
  for (const [anchor, , evidence] of links) {
    const target = `id="${anchor}"`;
    expect(page.split(target)).toHaveLength(2);
    if (evidence !== undefined) expect(page).toContain(`${target}${evidence}`);
  }
  expect(attention?.match(/and \d+ more/)?.[0]).toBe(more ? `and ${more} more` : undefined);
  if (sha256) expect(createHash('sha256').update(output).digest('hex')).toBe(sha256);
});
