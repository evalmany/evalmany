// The contracts of `spec/`, read from their index. `spec/README.md` lists each contract in a table
// or a list under a `##` heading that names the group. The site makes a page of each listed contract
// and a sidebar group of each heading, so the index is the one list of contracts. A contract is a
// `<name>.md` file of `spec/`, or the README of one of its folders. The index and the folder must
// agree: a contract that nothing lists, or a listed file that is not a contract, fails.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkTarget } from './links.mjs';
import { parse, toText, walk } from './markdown.mjs';

const INDEX = 'spec/README.md';

/** The files of `spec/` that are not contracts: the index, and the rules for coding agents. */
const NOT_CONTRACTS = new Set(['README.md', 'AGENTS.md', 'CLAUDE.md']);

/** The path of a contract: `spec/<name>.md`, or `spec/<folder>/README.md`. */
const CONTRACT_PATH = /^spec\/[^/]+(?:\.md|\/README\.md)$/;

/** The route of the page of a contract file: `spec/values.md` is `spec/values`. */
export const contractRoute = (file) => file.replace(/(?:\/README)?\.md$/, '');

/**
 * The repository paths that the links under `node` name. A link names a path as the site resolves
 * it, so `./values.md#a` is `spec/values.md`. A folder has no trailing slash.
 */
function linkedPaths(node) {
  const paths = [];
  for (const child of walk(node)) {
    const target = child.type === 'link' ? linkTarget(INDEX, child.url) : null;
    if (target !== null) paths.push(target.replace(/\/$/, ''));
  }
  return paths;
}

/** The `##` sections of the index, with the paths that the links of their tables and lists name. */
function sectionsOf(index) {
  const sections = [];
  for (const node of index.children) {
    if (node.type === 'heading' && node.depth === 2) {
      sections.push({ title: toText(node), targets: [] });
    } else if ((node.type === 'table' || node.type === 'list') && sections.length > 0) {
      sections.at(-1).targets.push(...linkedPaths(node));
    }
  }
  return sections;
}

/** The contract files that the folder `spec/` of `root` holds. */
function contractFilesIn(root) {
  const files = [];
  for (const entry of readdirSync(join(root, 'spec'), { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (existsSync(join(root, 'spec', entry.name, 'README.md'))) {
        files.push(`spec/${entry.name}/README.md`);
      }
    } else if (entry.name.endsWith('.md') && !NOT_CONTRACTS.has(entry.name)) {
      files.push(`spec/${entry.name}`);
    }
  }
  return files.sort();
}

/**
 * The contract that a link of the index names: a contract file, the README of a folder, or a link to
 * a folder that has a contract README. A link to anything else names no contract.
 */
function contractOf(target, present) {
  return CONTRACT_PATH.test(target)
    ? target
    : present.find((file) => file === `${target}/README.md`);
}

/**
 * The contracts of the repository at `root`, as `[{ title, files }]`: one group for each section of
 * the index that lists contracts, in index order, with its files (`spec/<name>.md` or
 * `spec/<folder>/README.md`) in the order of the links. A file that the index lists again, or lists
 * in a later section, belongs to its first place.
 */
export function readContracts(root) {
  const present = contractFilesIn(root);
  const listed = new Set();
  const groups = [];
  for (const { title, targets } of sectionsOf(parse(readFileSync(join(root, INDEX), 'utf8')))) {
    const fresh = [];
    for (const file of targets.map((target) => contractOf(target, present))) {
      if (file !== undefined && !listed.has(file)) {
        listed.add(file);
        fresh.push(file);
      }
    }
    if (fresh.length > 0) groups.push({ title, files: fresh });
  }
  const problems = [
    ...present
      .filter((file) => !listed.has(file))
      .map((file) => `${file} is in no table or list of ${INDEX}`),
    ...[...listed]
      .filter((file) => !present.includes(file))
      .map((file) => `${INDEX} lists ${file}, which is not a contract file`),
  ];
  if (problems.length > 0) {
    const list = problems.map((problem) => `  ${problem}`).join('\n');
    throw new Error(`${INDEX} and the contracts of spec/ disagree:\n${list}`);
  }
  return groups;
}
