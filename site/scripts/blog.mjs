import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

const ROOT_INDEX = 'index.mdx';

function isDraft(path) {
  const text = readFileSync(path, 'utf8');
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  try {
    return frontmatter !== null && parse(frontmatter[1])?.draft === true;
  } catch (cause) {
    throw new Error(`${path}: ${cause.message}`, { cause });
  }
}

/**
 * True when `directory` contains a public blog post. Every Markdown file under the blog folder
 * counts, including a nested `index.md`. `index.mdx` in the blog folder itself does not.
 */
export function hasPublicPost(directory) {
  const root = resolve(directory);
  if (!existsSync(root)) return false;
  return readdirSync(root, { withFileTypes: true, recursive: true }).some((entry) => {
    if (!(entry.isFile() && /\.mdx?$/.test(entry.name))) return false;
    if (entry.parentPath === root && entry.name === ROOT_INDEX) return false;
    return !isDraft(join(entry.parentPath, entry.name));
  });
}
