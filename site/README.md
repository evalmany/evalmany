# The trialkit site

The documentation site and home page of trialkit, made with [Astro](https://astro.build) and [Starlight](https://starlight.astro.build). It is a private workspace of the monorepo, and `pnpm check` does not build it.

## Run it

Install and build once at the root of the repository (`pnpm install && pnpm build`): the site runs the built `trialkit` command to make its reports (see [The reports](#the-reports)). It needs Node.js 22.23.4 or later, which is the minimum of Astro 7.

```sh
pnpm --filter site dev      # http://localhost:4321/trialkit/, with live reload
pnpm --filter site build    # the site in site/dist, with the search index and the link check
pnpm --filter site preview  # serves site/dist
pnpm --filter site test     # the tests of the content pipeline (node:test, no browser); pnpm test runs them too
```

At the root, `pnpm site:dev` and `pnpm site:build` run `dev` and `build`.

The build fails for a link to a page or a heading that does not exist (`starlight-links-validator`), and for a link of the repository's Markdown that the site cannot follow (see below).

## One source for the content

The pages of the docs are not written in `site/`. `scripts/` makes them from the Markdown of the repository and from `docs/comparison.json` each time `astro dev` or `astro build` starts, and `astro dev` makes them again when you save a source. The copies are in `src/content/docs/` and `src/generated/`, and git ignores them: change the source, never the copy.

| Source                                       | Page                                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| `docs/guide.md`                              | `/guide/`, and one page for each `##` section                                |
| `docs/design.md`                             | `/design/`, and one page for each `##` section                               |
| `docs/migrating.md`                          | `/migrating/`                                                                |
| `docs/comparison.json`                       | `/comparison/` and `/comparison/deepeval-checklist/`                         |
| `CONTRIBUTING.md`                            | `/contributing/`                                                             |
| `spec/README.md`                             | `/spec/`                                                                     |
| `examples/history/outcomes/README.md`        | `/evidence/pr-outcomes/`                                                     |
| `examples/metric-recipes/results/SUMMARY.md` | `/evidence/calibration/` (the full results README stays on GitHub)           |
| `packages/*/README.md`                       | `/reference/typescript/<name>/` (`judge` split by `##`)                      |
| `python/*/README.md`                         | `/reference/python/<name>/` (`judge` split by `##`)                          |
| `examples/*/README.md`                       | `/examples/<name>/`                                                          |
| `README.md`, the `## Packages` tables        | `/reference/`, grouped by language in README order                           |
| `README.md`, four `##` sections              | requirements, the pre-release build, reports, and when to use something else |
| `README.md`, its top                         | the home page (`src/pages/index.astro`), see below                           |

A page is its source, except that the `# Title` heading becomes the page title, the headings of a page that comes from a `##` section rise one level, each link gets the address that it needs on the site, and a report block gets a box and a frame (see [The reports](#the-reports)).

- A link to a source that has a page goes to that page. A link to a heading goes to the page that has the heading, with its id there. An address of this repository on GitHub (`https://github.com/lzehrung/trialkit/blob/main/docs/design.md`, as the package READMEs write it) follows the same rule.
- A page that no repository file holds, such as `/comparison/`, is linked by its public address (`https://lzehrung.github.io/trialkit/comparison/`), so the link also works on GitHub. On the site it becomes a link of the site, and a page or a heading that does not exist fails the build.
- The comparison pages have no Markdown file. `scripts/comparison.mjs` at the root renders their Markdown from `docs/comparison.json` each time the pages are made, and the edit link of both pages goes to the JSON. `pnpm docs:comparison` writes only the comparison block of the root `README.md`.
- A link to a heading of the root README stays on the site when that heading has a page: `Why trialkit` and `Start here` on the home page, `Packages` (and `TypeScript` and `Python`) on `/reference/`, and `Requirements and install`, `Before the first release`, `Reports and CI` and `Use something else when` on their own pages. Any other README heading goes to GitHub.
- A link to any other file or folder of the repository goes to that file or folder on GitHub.
- A link whose file or heading does not exist fails the build, with the file and the line. A relative image fails it too: use an absolute address.
- A source starts with one `# Title` heading and has no other one.

### The home page

`scripts/landing.mjs` extracts home page copy from the top of the root `README.md` by Markdown structure and fails the build if a required block is missing:

- Bold tagline under `# trialkit`, opening paragraph, and `Pre-release` blockquote.
- First `sh` block (install command), first `ts` block (example; leading `// file.ts` sets its title), caption paragraph (first inline code titles the terminal), and `text` block (output).
- Lists under `## Why trialkit` and `## Start here`. The "See the examples" button links to `/examples/minimal/`.

## The reports

A doc marks the place of a report with `<!-- report:start <name> -->` and `<!-- report:end -->`, and `scripts/reports.mjs` at the root (`pnpm docs:reports`) writes the Markdown report between them. The site shows that text as it is, because it is part of the source. The site adds the HTML report of the same history:

- `scripts/report-pages.mjs` runs the built `trialkit report` on each history that `REPORTS` of `scripts/reports.mjs` lists, when `astro dev` or `astro build` starts. It writes one self-contained file to `public/reports/<name>.html` (`/reports/<name>.html` on the site: the dev server of Astro does not serve the `index.html` of a folder) and puts a link back to the docs at its top. Git ignores `public/reports/`.
- After each block, `scripts/pages.mjs` adds a frame and a link to the report (`blockEdits` in `scripts/report-pages.mjs`). It wraps the text in `.report-text`, so wide tables scroll. `test/report-pages.test.mjs` checks frame targets and the back-link in a real report. The site build renders every history; `starlight-links-validator` checks page links.

Change the history, then run `pnpm docs:reports`. `pnpm check` fails when a block is out of date, and the site build fails when it cannot make a report (for example, when `pnpm build` has not run).

## Pages written in `site/`

- `src/pages/index.astro` is the home page. It is a page of its own, not a page of the docs, and it uses the layout of Starlight.
- `src/content/docs/blog/` is the blog (`starlight-blog`). It has no post now, and the plugin is not loaded, so the build has no `/blog/` page, header link or feed. A Markdown file in a subfolder counts as a post (`blog/2026/first.md`, `blog/second/index.md`). `blog/index.mdx` is the index, not a post. A post with `draft: true` does not turn the blog on. The first post without `draft: true` loads the plugin, the header link and the feed, and the build then checks the post's links.
  Restart `astro dev` after adding the first public post or removing the last one. Astro selects the blog plugin and its routes at startup. Production builds always read the current posts.
- `src/styles/custom.css` sets the accent color, `src/components/SiteTitle.astro` renders the text wordmark, `scripts/navigation.mjs` defines the sidebar, and `astro.config.mjs` wires the sidebar and plugins. All top-level groups in `scripts/navigation.mjs` start expanded (Design lists each design decision as a direct entry); only the TypeScript and Python package lists stay collapsed because each is a long list. Contributing is a single top-level page. The site loads no custom font, script, or analytics. Pagefind builds the search index (production build only).

## Publish the site

The hosted `site.yml` workflow is disabled to avoid runner charges. Use the local build for verification. To publish with GitHub Pages:

1. Make the repository public.
2. Turn on Pages with Actions as the source: `gh api -X POST repos/lzehrung/trialkit/pages -f build_type=workflow`.
3. Enable `site.yml` only when hosted builds are intended. While enabled, it builds each pull request and each push to `main`.
4. Start the `site` workflow on `main`. The deploy job requires a public repository. The site is at <https://lzehrung.github.io/trialkit/>.

To move the site to another address, update `SITE_URL` and `BASE` in `scripts/repo.mjs`, update hardcoded public URLs in `docs/design.md` and `site/README.md`, and run `pnpm docs:comparison`.
