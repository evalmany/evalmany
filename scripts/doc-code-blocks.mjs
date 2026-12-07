import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parse } from '../site/scripts/markdown.mjs';

/**
 * The line above a block that the checks leave out, with the reason. One comment for both
 * languages: a block that cannot compile or type-check (the API of another tool, a fragment).
 */
const NOT_CHECKED = /^<!--\s*not type-checked:\s*(\S.*?)\s*-->$/;

/** The files of a folder that hold rules for agents, not docs. */
const RULES = /^(AGENTS|CLAUDE)\.md$/;

export const slashes = (path) => path.replaceAll('\\', '/');

/**
 * The blocks of a Markdown text whose fence names one of `languages`, as `{ line, code, reason }`:
 * the line of the opening fence, the code, and the reason why the checks leave the block out
 * (`undefined` for a block that they check). A block in a list or a quote counts.
 */
export function codeBlocks(text, languages) {
  const blocks = [];
  const visit = (node) => {
    const children = node.children ?? [];
    for (const [index, child] of children.entries()) {
      if (child.type === 'code' && languages.includes(child.lang)) {
        const above = children[index - 1];
        const reason =
          above?.type === 'html' ? NOT_CHECKED.exec(above.value.trim())?.[1] : undefined;
        blocks.push({ line: child.position.start.line, code: child.value, reason });
      } else {
        visit(child);
      }
    }
  };
  visit(parse(text));
  return blocks;
}

/**
 * The docs that a check reads, as paths with `/` below `root`: the `files`, then each Markdown file
 * directly in a folder of `markdown` (`spec`), except the rules for agents, then the README of each
 * folder inside a folder of `readmes` (`packages`, `python`, `examples`) that has one, in the order of
 * the names. A new package or spec file is in the list with no edit here. A folder with no README
 * is the business of `check-docs.mjs`, which asks for one.
 */
export function listDocs(root, { files, markdown = [], readmes = [] }) {
  const named = (folder) => readdirSync(join(root, folder), { withFileTypes: true });
  const specs = markdown.flatMap((folder) =>
    named(folder)
      .filter((entry) => entry.isFile() && /\.md$/.test(entry.name) && !RULES.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .map((name) => posix.join(folder, name)),
  );
  const packages = readmes.flatMap((folder) =>
    named(folder)
      .filter(
        (entry) => entry.isDirectory() && existsSync(join(root, folder, entry.name, 'README.md')),
      )
      .map((entry) => entry.name)
      .sort()
      .map((name) => posix.join(folder, name, 'README.md')),
  );
  return [...files, ...specs, ...packages];
}

export function readDocs(root, docs) {
  return Object.fromEntries(docs.map((doc) => [doc, readFileSync(join(root, doc), 'utf8')]));
}

/**
 * The blocks that a check keeps, as `{ name, doc, fence, code }` (`name` is the file that the check
 * writes, `fence` the line of the opening fence), with the problems of the docs. `sources` is
 * `{ file: text }`. A doc with no block to check is a problem, also when it has blocks and all are
 * left out. Contracts and example READMEs can show data or commands only. Other documents need
 * a block unless the caller lists them in `optional`.
 */
export function keptBlocks({ sources, languages, label, optional, fileName }) {
  const kept = [];
  const problems = [];
  for (const [doc, text] of Object.entries(sources)) {
    const before = kept.length;
    for (const { line, code, reason } of codeBlocks(text, languages)) {
      if (reason !== undefined) continue;
      kept.push({ name: fileName(kept.length + 1), doc, fence: line, code });
    }
    if (
      kept.length === before &&
      !optional.includes(doc) &&
      !doc.startsWith('spec/') &&
      !doc.startsWith('examples/')
    ) {
      problems.push(`${doc}: found no ${label} block to check`);
    }
  }
  return { kept, problems };
}

/** Writes each of `blocks` to `scratch`, as the text that `source(block)` makes of it. */
export function writeBlocks(scratch, blocks, source) {
  for (const block of blocks) writeFileSync(join(scratch, block.name), source(block));
}

/**
 * Where line `line` of the file `name` is in the docs: `{ where, rank }`, the doc with its line and
 * the place in the list (the order of the docs, then the line). `undefined` when `name` is not a
 * block: the caller names the place of a file that it wrote itself.
 */
export function placeOf(name, line, blocks, docs) {
  const block = blocks.find((candidate) => candidate.name === name);
  if (block === undefined) return undefined;
  const docLine = block.fence + line;
  return { where: `${block.doc}:${docLine}`, rank: docs.indexOf(block.doc) * 1e6 + docLine };
}
