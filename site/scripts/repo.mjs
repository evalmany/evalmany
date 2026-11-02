// Where the site is published and where it points to. The content pipeline, the Astro config and the
// landing page share these values, so each fact has one place. This module has no imports, so a
// page of the site can import it.

/** The origin that serves the site. Change it, and `BASE`, when the site gets its own domain. */
export const SITE_URL = 'https://lzehrung.github.io';

/** The path that the site is served under, with no trailing slash (`''` for a domain of its own). */
export const BASE = '/trialkit';

/** The repository, which a link to a file of the repository (not a page of the site) points to. */
export const GITHUB_URL = 'https://github.com/lzehrung/trialkit';

/** The branch that those links name. */
export const BRANCH = 'main';

/** The address of a page of the site. An empty route is the home page. */
export function siteUrl(route, hash = '') {
  return `${BASE}/${route ? `${route}/` : ''}${hash ? `#${hash}` : ''}`;
}
