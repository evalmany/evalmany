// Rewrites the links of the repository's Markdown for the site. A link in `docs/guide.md` such as
// `../examples/minimal` works on GitHub. On the site, it must point to a page of the site, or to the
// file on GitHub. The rewrite changes only the address of a link, in the source text, and it fails
// for a link whose target or heading does not exist, so a moved file shows up when the site builds.
import { posix } from 'node:path';
import { span, walk } from './markdown.mjs';
import { BASE, BRANCH, GITHUB_URL, RETIRED_ADDRESSES, SITE_URL, siteUrl } from './repo.mjs';

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const ESCAPE = /[.*+?^${}()|[\]\\]/g;
// A link to a file of this repository on GitHub, as the READMEs of the packages write it.
const OWN_URL = new RegExp(
  `^${GITHUB_URL.replace(ESCAPE, '\\$&')}/(?:blob|tree)/${BRANCH}/([^#?]*)(?:#(.*))?$`,
);

// A link to a page of this site by its public address. A README writes it where GitHub shows no
// file for the page (the pages that are made from data), and a reader on the site stays on the site.
const SITE_PREFIX = `${SITE_URL}${BASE}/`;

const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/**
 * The repository path that a link of the file `from` names, or `null` when the link names no other
 * file: an address with a scheme, or a heading of `from` itself. A path that starts with `..` is
 * outside the repository. The path of a folder keeps its trailing slash.
 */
export function linkTarget(from, url) {
  const path = ABSOLUTE.test(url) ? '' : url.split('#')[0];
  return path === '' ? null : posix.normalize(posix.join(posix.dirname(from), decode(path)));
}

/** Whether `url` is an address that the site left, or an address below it. */
const isRetired = (url) =>
  RETIRED_ADDRESSES.some(
    (address) => url.startsWith(address) && !/[\w.-]/.test(url.charAt(address.length)),
  );

/**
 * Makes a function `resolve(from, url)` that gives the address that a link needs on the site.
 * `from` is the repository path of the file that holds the link, `url` is the address in the link.
 *
 * `pages` maps the repository path of each source that has a page on the site to
 * `{ file, route, anchors }`. A folder that has no README but has an index page is keyed by the
 * path of the folder. `anchors` maps each heading id of the source to the page and the id that the
 * heading has on the site, or it is `null` when the ids are not known. A README heading with
 * `github: true` stays on GitHub; any other anchor is a page of the site. A hash that is not in
 * `anchors` is an error.
 *
 * `routes` maps the route of every page of the site, also a page that no repository file has, to
 * the set of its heading ids, or to `null` when the ids are not known (the home page). A link by
 * public address (the site address, `BASE` and a route, such as `comparison/`) is checked against it.
 * `files` names the other files that the site serves, such as `llms.txt`.
 * A link to an address that the site left (`RETIRED_ADDRESSES`) is an error.
 */
export function createResolver({
  pages,
  exists,
  isDirectory,
  routes = new Map(),
  files = new Set(),
}) {
  const pageOf = (path) =>
    pages.get(path) ?? (isDirectory(path) ? pages.get(posix.join(path, 'README.md')) : undefined);

  function githubUrl(path, hash) {
    if (!path) return GITHUB_URL;
    const kind = isDirectory(path) ? 'tree' : 'blob';
    const address = encodeURI(path).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    return `${GITHUB_URL}/${kind}/${BRANCH}/${address}${hash ? `#${hash}` : ''}`;
  }

  function viaPage(page, hash, rawHash) {
    if (!hash) return siteUrl(page.route);
    if (page.anchors === null) return githubUrl(page.file, rawHash);
    const anchor = page.anchors.get(hash) ?? page.anchors.get(hash.toLowerCase());
    if (!anchor) throw new Error(`${page.file} has no heading "#${hash}"`);
    if (anchor.github) return githubUrl(page.file, rawHash);
    return siteUrl(anchor.route, anchor.hash);
  }

  function resolveOwnUrl(url) {
    const own = OWN_URL.exec(url);
    const page = own && pageOf(decode(own[1]).replace(/\/$/, ''));
    return page ? viaPage(page, decode(own[2] ?? ''), own[2] ?? '') : url;
  }

  /** A public address of the site: the same page on the site, if the page and its heading exist. */
  function resolveSiteUrl(url) {
    const [path, ...hashes] = url.slice(SITE_PREFIX.length).split('#');
    if (files.has(path)) return `${BASE}/${url.slice(SITE_PREFIX.length)}`;
    const route = path.replace(/\/$/, '');
    const hash = decode(hashes.join('#'));
    const ids = routes.get(route);
    if (ids === undefined) throw new Error(`${url} is not a page of the site`);
    if (hash && ids !== null && !ids.has(hash)) throw new Error(`${url} has no heading "#${hash}"`);
    return siteUrl(route, hash);
  }

  /** The repository path that a relative link names, from the file that holds the link. */
  function repoPath(from, url) {
    const target = linkTarget(from, url);
    if (target === '..' || target.startsWith('../')) {
      throw new Error(`${url} is outside the repository`);
    }
    const found = target === '.' ? '' : target.replace(/\/$/, '');
    if (found && !exists(found)) throw new Error(`${url} does not exist (${found})`);
    return found;
  }

  function resolveAbsolute(url) {
    if (isRetired(url)) {
      throw new Error(`${url} is an old address of the site, which is at ${SITE_PREFIX}`);
    }
    return url.startsWith(SITE_PREFIX) ? resolveSiteUrl(url) : resolveOwnUrl(url);
  }

  return function resolve(from, url) {
    if (ABSOLUTE.test(url)) return resolveAbsolute(url);
    const [path, ...hashes] = url.split('#');
    const rawHash = hashes.join('#');
    const file = path === '' ? from : repoPath(from, url);
    const page = path === '' ? pages.get(from) : pageOf(file);
    return page ? viaPage(page, decode(rawHash), rawHash) : githubUrl(file, rawHash);
  };
}

/**
 * The edits that give each link under `root` its address on the site. Each edit is
 * `{ start, end, text }` in the offsets of `source`. A link that cannot work is added to `problems`
 * (a list of strings), and the caller reports them all together. `file` is the repository path of
 * the source, where its relative links start. `label` names the source in a problem; it is `file`,
 * unless the lines are not those of `file` (a page that is made from data).
 */
export function linkEdits({ file, label = file, source, root, resolve, problems }) {
  const edits = [];
  for (const node of walk(root)) {
    if (node.type === 'image' && !ABSOLUTE.test(node.url)) {
      problems.push(
        `${label}:${node.position.start.line}: relative image ${node.url} is not supported`,
      );
    }
    if (node.type !== 'link' && node.type !== 'definition') continue;
    const address = locateAddress(source, node);
    if (!address) continue;
    const url = source.slice(address.start, address.end);
    try {
      const text = resolve(file, url);
      if (text !== url) edits.push({ ...address, text });
    } catch (error) {
      problems.push(`${label}:${node.position.start.line}: ${error.message}`);
    }
  }
  return edits;
}

/**
 * Where the address of a link is in the source: `[text](address "title")` or
 * `[label]: address "title"`. An autolink (`<https://...>`) and a reference (`[text][label]`) have
 * no address of their own, so the result is `null`.
 */
function locateAddress(source, node) {
  const { start, end } = span(node);
  let at;
  if (node.type === 'definition') {
    const label = /^\[(?:[^\]\\]|\\.)*\]:\s*/.exec(source.slice(start, end));
    if (!label) return null;
    at = start + label[0].length;
  } else {
    if (source[start] !== '[') return null;
    const last = node.children.at(-1);
    const labelEnd = last ? last.position.end.offset : start + 1;
    if (!source.startsWith('](', labelEnd)) return null;
    at = labelEnd + 2;
  }
  return addressAt(source, at, end);
}

function addressAt(source, from, limit) {
  let i = from;
  while (i < limit && /\s/.test(source[i])) i += 1;
  if (source[i] !== '<') return { start: i, end: bareAddressEnd(source, i, limit) };
  const close = source.indexOf('>', i + 1);
  return close === -1 || close >= limit ? null : { start: i + 1, end: close };
}

/** The end of an address with no `<...>`: a space, or the `)` that closes the link. */
function bareAddressEnd(source, from, limit) {
  let depth = 0;
  let i = from;
  while (i < limit && !/\s/.test(source[i])) {
    const c = source[i];
    if (c === ')' && depth === 0) break;
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    i += c === '\\' ? 2 : 1;
  }
  return i;
}
