import type { RateEstimate } from '../read/types.js';

/**
 * A small document: the same facts, written as plain text or as GitHub-flavored Markdown here, and
 * as HTML by `html.ts`. Blocks hold plain text. The writers escape it, so a case id or a label cannot
 * add syntax.
 */
export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: Inline }
  | { type: 'list'; items: readonly Inline[] }
  | Table;

export interface Table {
  type: 'table';
  header: readonly string[];
  align: readonly Align[];
  rows: Iterable<readonly Inline[]> & { readonly length: number };
}

export type Align = 'left' | 'right';

/**
 * Text with a meaning that a writer can show. Markdown and HTML show `strong`, `em` and `code`. HTML
 * also shows the color key of a `series`, links a `run`, the start time of a run, to the page of
 * the run, colors an `outcome`, and adds the passed and counted ones to a `rate`; Markdown shows
 * their text alone. Plain text shows the text of every span alone.
 */
export interface Span {
  text: string;
  mark:
    | 'strong'
    | 'em'
    | 'code'
    | 'series'
    | { run: string }
    | { outcome: string }
    | { rate: RateEstimate; unit: 'cases' | 'trials'; cases: number; trials: number };
}

/** Text: a string, a span, or strings and spans in order. */
export type Inline = string | Span | readonly (string | Span)[];

/** The strings and spans of a text, in order. */
export function spans(text: Inline): readonly (string | Span)[] {
  if (typeof text === 'string') return [text];
  return 'mark' in text ? [text] : text;
}

/** Escapes Markdown syntax and flattens line breaks. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>|#~&]/g, '\\$&').replace(/\s*[\r\n]+\s*/g, ' ');
}

export function writeMarkdown(blocks: readonly Block[]): string {
  return `${blocks.map(markdownBlock).join('\n\n')}\n`;
}

export function writeText(blocks: readonly Block[]): string {
  return `${blocks.map(textBlock).join('\n\n')}\n`;
}

function markdownBlock(block: Block): string {
  switch (block.type) {
    case 'heading':
      return `${'#'.repeat(block.level + 1)} ${escapeMarkdown(block.text)}`;
    case 'paragraph':
      return markdownInline(block.text);
    case 'list':
      return block.items.map((item) => `- ${markdownInline(item)}`).join('\n');
    case 'table': {
      const lines = [
        markdownRow(block.header),
        markdownRow(block.align.map((align) => (align === 'right' ? '--:' : ':--'))),
      ];
      for (const row of block.rows) lines.push(markdownRow(row));
      return lines.join('\n');
    }
  }
}

/** A table row. The alignment row passes `---` cells, which have nothing to escape. */
export function markdownRow(cells: readonly Inline[]): string {
  return `| ${cells.map(markdownInline).join(' | ')} |`;
}

function markdownInline(text: Inline): string {
  return spans(text)
    .map((part) => {
      if (typeof part === 'string') return escapeMarkdown(part);
      if (part.mark === 'strong') return `**${escapeMarkdown(part.text)}**`;
      if (part.mark === 'em') return `_${escapeMarkdown(part.text)}_`;
      return part.mark === 'code' ? codeSpan(part.text) : escapeMarkdown(part.text);
    })
    .join('');
}

/**
 * A code span. Its delimiter is longer than any run of backticks in the text, and a pipe is escaped,
 * which a table cell needs even inside a code span.
 */
function codeSpan(text: string): string {
  const flat = text.replace(/\s*[\r\n]+\s*/g, ' ').replaceAll('|', '\\|');
  const fence = '`'.repeat(Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** The text of a text, without its marks. */
function plain(text: Inline): string {
  return spans(text)
    .map((part) => (typeof part === 'string' ? part : part.text))
    .join('');
}

function textBlock(block: Block): string {
  switch (block.type) {
    case 'heading':
      return `${block.text}\n${(block.level === 1 ? '=' : '-').repeat(block.text.length)}`;
    case 'paragraph':
      return plain(block.text);
    case 'list':
      return block.items.map((item) => `- ${plain(item)}`).join('\n');
    case 'table':
      return textTable(
        block.header,
        block.align,
        Array.from(block.rows, (row) => row.map(plain)),
      );
  }
}

/** Columns that line up, with two spaces between them. */
function textTable(
  header: readonly string[],
  align: readonly Align[],
  rows: readonly (readonly string[])[],
): string {
  const widths = header.map((cell) => cell.length);
  for (const row of rows) {
    for (let column = 0; column < widths.length; column++) {
      const width = row[column]?.length ?? 0;
      if (width > (widths[column] ?? 0)) widths[column] = width;
    }
  }
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) => {
        const width = widths[column] ?? 0;
        return align[column] === 'right' ? cell.padStart(width) : cell.padEnd(width);
      })
      .join('  ')
      .trimEnd();
  return [line(header), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join(
    '\n',
  );
}
