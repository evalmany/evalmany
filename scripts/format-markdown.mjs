// Markdown text as Biome formats the file `file`. The docs that `pnpm docs:reports` and `pnpm docs:comparison`
// write must already have the format of the repository, so that `pnpm lint` passes after them.
// Only the callers that write Markdown need Biome (a caller that runs a report and nothing else, as
// the site does, works without it), so Biome is resolved when `formatMarkdown` runs, not when the
// module loads.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

/** `text` as Biome formats the Markdown file `file` (it names the file for the settings). */
export function formatMarkdown(text, file) {
  const biome = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome');
  return execFileSync(process.execPath, [biome, 'format', `--stdin-file-path=${file}`], {
    cwd: root,
    input: text,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
}
