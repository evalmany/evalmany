// The Astro integration that makes the pages from the Markdown of the repository (see
// `generate.mjs`), and the HTML reports that the pages show in frames (see `report-pages.mjs`). It
// runs when the dev server and the build start, so `astro dev` and `astro build` need no extra step,
// except `pnpm build` once: the reports come from the built `evalmany` command. In the dev server,
// it also watches the sources: edit `docs/guide.md` and the page changes. At the end of a build, it
// writes the Markdown edition of the site (see `llms.mjs`) into the output, so that no file of an
// earlier build stays.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate, repoRoot, sourceFiles } from './generate.mjs';
import { BASE, copyPath } from './repo.mjs';
import { publishReports } from './report-pages.mjs';

/** Throws unless the built page of `route` in `dir` links its Markdown copy and `llms.txt`. */
function checkHead(dir, route) {
  const tags = readFileSync(join(dir, route, 'index.html'), 'utf8').match(/<link\b[^>]*>/g) ?? [];
  const links = (...attributes) =>
    tags.some((tag) => attributes.every((attribute) => tag.includes(attribute)));
  const copy = `href="${BASE}/${copyPath(route)}"`;
  if (
    !(
      links('rel="alternate"', 'type="text/markdown"', copy) &&
      links('rel="describedby"', `href="${BASE}/llms.txt"`)
    )
  ) {
    throw new Error(`${route}: the built page does not link its Markdown copy and llms.txt`);
  }
}

/**
 * Writes the files of the Markdown edition into the built site at `dir`, and checks that the page
 * of each copy links it in its head.
 */
export function publishEdition(dir, edition) {
  for (const [path, text] of edition) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    if (path.endsWith('/index.md')) checkHead(dir, path.slice(0, -'/index.md'.length));
  }
}

export function repoContent() {
  let edition;
  return {
    name: 'repo-content',
    hooks: {
      'astro:config:setup': ({ command, logger }) => {
        if (command === 'preview') return;
        logger.info(`${publishReports().length} reports made with evalmany report`);
        const site = generate();
        edition = site.edition;
        logger.info(`${site.paths.length} pages made from the Markdown of the repository`);
      },
      'astro:server:setup': ({ server, logger }) => {
        const sources = new Set(sourceFiles().map((file) => resolve(repoRoot, file)));
        server.watcher.add([...sources]);
        server.watcher.on('change', (changed) => {
          if (!sources.has(resolve(changed))) return;
          const name = relative(repoRoot, changed).replaceAll('\\', '/');
          try {
            logger.info(`${name} changed: ${generate().paths.length} pages made`);
          } catch (error) {
            logger.error(error instanceof Error ? error.message : String(error));
          }
        });
      },
      'astro:build:done': ({ dir, logger }) => {
        publishEdition(fileURLToPath(dir), edition);
        logger.info(`${edition.size} files of the Markdown edition written`);
      },
    },
  };
}
