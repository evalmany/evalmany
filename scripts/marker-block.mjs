// A generated block of a Markdown file, between a start and an end marker line.
import { formatWithBiome } from './format-with-biome.mjs';

/**
 * `text` with `body`, formatted as `pnpm format` leaves it in `file`, between the marker lines of
 * `name`. `what` says in the error message what the block holds.
 */
export function withMarkerBlock(text, { file, name, what, body }) {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const marker = (line) => [...text.matchAll(new RegExp(`^${line}\\r?$`, 'gm'))];
  const [first, ...moreStarts] = marker(start);
  const [last, ...moreEnds] = marker(end);
  if (
    !(first && last) ||
    moreStarts.length > 0 ||
    moreEnds.length > 0 ||
    first.index > last.index
  ) {
    throw new Error(`${file}: needs one ${start} line, then one ${end} line (${what})`);
  }
  const formatted = formatWithBiome(body(), file).trimEnd();
  return `${text.slice(0, first.index + first[0].length)}\n\n${formatted}\n\n${text.slice(last.index)}`;
}
