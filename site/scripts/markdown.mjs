// Small helpers over the Markdown syntax tree (mdast) that the content pipeline shares. A tree keeps
// the offset of each node in the source text, so the pipeline changes the source in place and never
// writes a tree back to Markdown (which would reformat the text).
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const processor = unified().use(remarkParse).use(remarkGfm);

/** The tree of a Markdown text, with GitHub tables and strike-through. */
export function parse(text) {
  return processor.parse(text);
}

/** Every node of a tree, in document order. */
export function* walk(node) {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}

/** The plain text of a node. It is what a heading id and a page title are made from. */
export function toText(node) {
  if (typeof node.value === 'string') return node.value;
  return (node.children ?? []).map(toText).join('');
}

/** The start and the end of a node, as offsets in the source text. */
export function span(node) {
  return { start: node.position.start.offset, end: node.position.end.offset };
}

/**
 * Replaces ranges of a text. Each edit is `{ start, end, text }`, with offsets in `source`, and the
 * ranges must not overlap.
 */
export function applyEdits(source, edits) {
  let out = '';
  let at = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    if (edit.start < at) throw new Error(`two edits overlap at offset ${edit.start}`);
    out += source.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + source.slice(at);
}

/** The first sentences of a paragraph, as a page description for search engines and link previews. */
export function describe(paragraph, limit = 200) {
  const text = toText(paragraph).replace(/\s+/g, ' ').trim();
  let out = '';
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (sentence.endsWith(':')) break;
    if (out && `${out} ${sentence}`.length > limit) break;
    out = out ? `${out} ${sentence}` : sentence;
  }
  if (out.length <= limit) return out;
  return `${out.slice(0, limit - 1).replace(/\s+\S*$/, '')}…`;
}
