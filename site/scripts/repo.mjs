// Where the site is published and where it points to. The content pipeline, the Astro config and the
// landing page share these values, so each fact has one place. This module has no imports, so a
// page of the site can import it.

/**
 * The origin that serves the site. Change it, and `BASE`, when the site moves: see "Publish the
 * site" in site/README.md.
 */
export const SITE_URL = 'https://evalmany.com';

/** The path that the site is served under, with no trailing slash (`''` for a domain of its own). */
export const BASE = '';

/**
 * The addresses that served the site before, each an origin and a path with no trailing slash. A
 * link to one of them fails the build. When the site moves, add the old address here.
 */
export const RETIRED_ADDRESSES = [
  'https://lzehrung.github.io/trialkit',
  'https://trialkit.pages.dev/trialkit',
];

/** The repository, which a link to a file of the repository (not a page of the site) points to. */
export const GITHUB_URL = 'https://github.com/evalmany/evalmany';

/** The branch that those links name. */
export const BRANCH = 'main';

/** The address of a page of the site. An empty route is the home page. */
export function siteUrl(route, hash = '') {
  return `${BASE}/${route ? `${route}/` : ''}${hash ? `#${hash}` : ''}`;
}

/** The Markdown copy of the page at `route`, as a path below the root of the site. */
export const copyPath = (route) => `${route}/index.md`;
