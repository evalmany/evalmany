import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The contracts of the folder `spec/` of the repository at `root`, found from the files and not
 * from the index: `files` are its Markdown files, but not the index and the rules for coding
 * agents, and `folders` are the folders that have a README. Each is a repository path.
 */
export function contractsOnDisk(root) {
  const entries = readdirSync(join(root, 'spec'), { withFileTypes: true });
  const rules = ['README.md', 'AGENTS.md', 'CLAUDE.md'];
  return {
    files: entries
      .filter(
        (entry) => entry.isFile() && entry.name.endsWith('.md') && !rules.includes(entry.name),
      )
      .map((entry) => `spec/${entry.name}`),
    folders: entries
      .filter(
        (entry) => entry.isDirectory() && existsSync(join(root, 'spec', entry.name, 'README.md')),
      )
      .map((entry) => `spec/${entry.name}`),
  };
}
