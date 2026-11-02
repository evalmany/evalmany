// The Astro integration that makes the pages from the Markdown of the repository (see
// `generate.mjs`). It runs when the dev server and the build start, so `astro dev` and
// `astro build` need no extra step. In the dev server, it also watches the sources: edit
// `docs/guide.md` and the page changes.
import { relative, resolve } from 'node:path';
import { generate, repoRoot, sourceFiles } from './generate.mjs';

export function repoContent() {
  return {
    name: 'repo-content',
    hooks: {
      'astro:config:setup': ({ command, logger }) => {
        if (command === 'preview') return;
        logger.info(`${generate().length} pages made from the Markdown of the repository`);
      },
      'astro:server:setup': ({ server, logger }) => {
        const sources = new Set(sourceFiles().map((file) => resolve(repoRoot, file)));
        server.watcher.add([...sources]);
        server.watcher.on('change', (changed) => {
          if (!sources.has(resolve(changed))) return;
          const name = relative(repoRoot, changed).replaceAll('\\', '/');
          try {
            logger.info(`${name} changed: ${generate().length} pages made`);
          } catch (error) {
            logger.error(error instanceof Error ? error.message : String(error));
          }
        });
      },
    },
  };
}
