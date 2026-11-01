import { escapeMarkdown } from './markdown.js';

/**
 * A small document: the same facts, written as plain text or as GitHub-flavored Markdown. Blocks
 * hold plain text. The Markdown writer escapes it, so a case id or a label cannot add syntax.
 */
export type Block =
  | { type: 'heading'; level: 1 | 2; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: readonly string[] }
  | { type: 'table'; header: readonly string[]; align: readonly Align[]; rows: readonly Row[] };

export type Align = 'left' | 'right';
type Row = readonly string[];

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
      return escapeMarkdown(block.text);
    case 'list':
      return block.items.map((item) => `- ${escapeMarkdown(item)}`).join('\n');
    case 'table':
      return [
        markdownRow(block.header),
        markdownRow(block.align.map((align) => (align === 'right' ? '--:' : ':--'))),
        ...block.rows.map(markdownRow),
      ].join('\n');
  }
}

/** A table row. The alignment row passes `---` cells, which have nothing to escape. */
function markdownRow(cells: Row): string {
  return `| ${cells.map(escapeMarkdown).join(' | ')} |`;
}

function textBlock(block: Block): string {
  switch (block.type) {
    case 'heading':
      return `${block.text}\n${(block.level === 1 ? '=' : '-').repeat(block.text.length)}`;
    case 'paragraph':
      return block.text;
    case 'list':
      return block.items.map((item) => `- ${item}`).join('\n');
    case 'table':
      return textTable(block.header, block.align, block.rows);
  }
}

/** Columns that line up, with two spaces between them. */
function textTable(header: Row, align: readonly Align[], rows: readonly Row[]): string {
  const widths = header.map((cell, column) =>
    Math.max(cell.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  const line = (cells: Row) =>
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
