# The trialkit site

The documentation site and home page of trialkit, made with [Astro](https://astro.build) and [Starlight](https://starlight.astro.build). It is a private workspace of the monorepo: nobody publishes it to npm, and `pnpm check` does not build it.

## Run it

Install and build once at the root of the repository (`pnpm install && pnpm build`): the site runs the built `trialkit` command to make its reports (see [The reports](#the-reports)). It needs Node.js 22.23.4 or later, which is the minimum of Astro 7.

```sh
pnpm --filter site dev      # http://localhost:4321/trialkit/, with live reload
pnpm --filter site build    # the site in site/dist, with the search index and the link check
pnpm --filter site preview  # serves site/dist
pnpm --filter site test     # the tests of the content pipeline (node:test, no browser)
```

`pnpm site:dev` and `pnpm site:build` at the root run the first two.

The build fails for a link to a page or a heading that does not exist (`starlight-links-validator`), and for a link of the repository's Markdown that the site cannot follow (see below).

## One source for the content

The pages of the docs are not written in `site/`. `scripts/` makes them from the Markdown of the repository each time `astro dev` or `astro build` starts, and `astro dev` makes them again when you save a source. The copies are in `src/content/docs/` and `src/generated/`, and git ignores them: change the source, never the copy.

| Source                               | Page                                               |
| ------------------------------------ | -------------------------------------------------- |
| `docs/guide.md`                      | `/guide/`, and one page for each `##` section      |
| `docs/design.md`                     | `/design/`, and one page for each `##` section     |
| `docs/migrating.md`                  | `/migrating/`                                      |
| `CONTRIBUTING.md`                    | `/contributing/`                                   |
| `packages/*/README.md`               | `/reference/typescript/<name>/`                    |
| `python/*/README.md`                 | `/reference/python/<name>/`                        |
| `examples/*/README.md`               | `/examples/<name>/`                                |
| `README.md`, the `## Packages` table | `/reference/`, in the order of the table           |
| `README.md`, its top                 | the home page (`src/pages/index.astro`), see below |

A page is its source with three changes: the `# Title` heading becomes the page title, the headings of a page that comes from a `##` section rise one level, and each link gets the address that it needs on the site.

- A link to a source that has a page goes to that page. A link to a heading goes to the page that has the heading, with its id there. An address of this repository on GitHub (`https://github.com/lzehrung/trialkit/blob/main/docs/design.md`, as the package READMEs write it) follows the same rule.
- A link to any other file or folder of the repository goes to that file or folder on GitHub.
- A link whose file or heading does not exist fails the build, with the file and the line. A relative image fails it too: use an absolute address.
- A source starts with one `# Title` heading and has no other one.

### The home page

The words of the home page come from the top of the root `README.md`, so the copy lives in one place: the tagline (the bold line under the title), the first paragraph, the block quote that starts with `Pre-release`, the first `sh` code block (the install command), the first `ts` code block (the example; a first line `// file.ts` names the file), the paragraph before the `text` block (the output), and the lists under `## Why trialkit` and `## Start here`. `scripts/landing.mjs` finds each part by its shape, and the build fails with a message that names the part when the README no longer has it.

## The reports

The history reports of the docs have two forms. A doc marks the place of a report with `<!-- report:start <name> -->` and `<!-- report:end -->`, and `scripts/reports.mjs` at the root (`pnpm docs:reports`) writes the Markdown report between them. The site shows that text as it is, because it is part of the source. The site adds the HTML report of the same history:

- `scripts/report-pages.mjs` runs the built `trialkit report` on each history that `REPORTS` of `scripts/reports.mjs` lists, when `astro dev` or `astro build` starts. It writes one self-contained file to `public/reports/<name>.html` (`/reports/<name>.html` on the site: the dev server of Astro does not serve the `index.html` of a folder) and puts a link back to the docs at its top. Git ignores `public/reports/`.
- After each block, `scripts/pages.mjs` adds a frame that shows the HTML report, and a link to it (`blockEdits` in `scripts/report-pages.mjs`). It also puts the text of the block in a box (`.report-text` in `src/styles/custom.css`), so that its wide table keeps its rows on one line and scrolls. `starlight-links-validator` checks the link to the file but not the frame, so `test/report-pages.test.mjs` checks that every frame has its file, and that the file links back to a page of the site.

Change the history, then run `pnpm docs:reports`. `pnpm check` fails when a block is out of date, and the site build fails when it cannot make a report (for example, when `pnpm build` has not run).

## Pages written in `site/`

- `src/pages/index.astro` is the home page. It is a page of its own, not a page of the docs, and it uses the layout of Starlight.
- `src/content/docs/blog/` is the blog (`starlight-blog`). A post with `draft: true` is in the dev server and not in the build. While every post is a draft, the header has no link to the blog, and the blog has no feed. Remove `draft: true` from `introducing-trialkit.md` to publish the first post: the link and the feed appear.
- `src/styles/custom.css` has the accent colour, `src/components/SiteTitle.astro` the text wordmark, and `astro.config.mjs` the sidebar and the plugins. The site loads no font and no script of its own, and it has no analytics. The search is Pagefind, which the build makes (the dev server has no search).

## Publish the site

`.github/workflows/site.yml` builds the site on each pull request and each push to main. Its deploy job runs only when the repository is public, because GitHub Pages is not available for a private repository on a free plan (the API answers HTTP 422). To publish:

1. Make the repository public.
2. Turn on Pages with Actions as the source: `gh api -X POST repos/lzehrung/trialkit/pages -f build_type=workflow`.
3. Push to `main`, or start the `site` workflow by hand. The site is at <https://lzehrung.github.io/trialkit/>.

For another address, change `SITE_URL` and `BASE` in `scripts/repo.mjs`: every link of the site follows them.
