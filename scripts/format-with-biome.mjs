// Format generated files with the repository's Biome settings. Read-only callers do not need
// Biome, so resolve it only when the formatter runs.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

/** Format `text` with the settings for the supplied repository-relative `file`. */
export function formatWithBiome(text, file) {
  const biome = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome');
  return execFileSync(process.execPath, [biome, 'format', `--stdin-file-path=${file}`], {
    cwd: root,
    input: text,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
}
