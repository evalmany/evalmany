# The evalmany site

The documentation site and home page of evalmany, made with [Astro](https://astro.build) and [Starlight](https://starlight.astro.build). It is a private workspace of the monorepo, and `pnpm check` does not build it.

## Run it

Install and build once at the root of the repository (`pnpm install && pnpm build`): the site runs the built `evalmany` command to make its reports (see [The reports](#the-reports)). It needs Node.js 22.23.4 or later, which is the minimum of Astro 7.

```sh
pnpm --filter site dev      # http://localhost:4321/, with live reload
pnpm --filter site build    # the site in site/dist, with the search index and the link check
pnpm --filter site preview  # serves site/dist
pnpm --filter site test     # the tests of the content pipeline (node:test, no browser); pnpm test runs them too
```

At the root, `pnpm site:dev` and `pnpm site:build` run `dev` and `build`.

The build fails for a link to a page or a heading that does not exist (`starlight-links-validator`), and for a link of the repository's Markdown that the site cannot follow (see below).

## One source for the content

The pages of the docs are not written in `site/`. `scripts/` makes them from the Markdown of the repository and from `docs/comparison.json` each time `astro dev` or `astro build` starts, and `astro dev` makes them again when you save a source. The copies are in `src/content/docs/` and `src/generated/`, and git ignores them: change the source, never the copy.

| Source                                            | Page                                                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `docs/guide.md`                                   | `/guide/`, and one page for each `##` section                                                  |
| `docs/design.md`                                  | `/design/`, and one page for each `##` section                                                 |
| `docs/migrating.md`                               | `/migrating/`                                                                                  |
| `docs/comparison.json`                            | `/comparison/` and `/comparison/deepeval-checklist/`                                           |
| `CONTRIBUTING.md`                                 | `/contributing/`                                                                               |
| `spec/README.md`, and each contract that it lists | `/spec/`, and one page for each contract (see [The Contracts section](#the-contracts-section)) |
| `examples/history/outcomes/README.md`             | `/evidence/pr-outcomes/`                                                                       |
| `examples/metric-recipes/results/SUMMARY.md`      | `/evidence/calibration/` (the full results README stays on GitHub)                             |
| `packages/*/README.md`                            | `/reference/typescript/<name>/` (`judge` split by `##`)                                        |
| `python/*/README.md`                              | `/reference/python/<name>/` (`judge` split by `##`)                                            |
| `examples/*/README.md`                            | `/examples/<name>/`, and `/examples/`, an index of them                                        |
| `README.md`, the `## Packages` section            | `/reference/`: the lead-in and the tables, grouped by language in README order                 |
| `README.md`, four `##` sections                   | requirements, the pre-release build, reports, and when to use something else                   |
| `README.md`, its top                              | the home page (`src/pages/index.astro`), see below                                             |

A page is its source, except that the `# Title` heading becomes the page title, the headings of a page that comes from a `##` section rise one level, each link gets the address that it needs on the site, and a report block gets a box and a frame (see [The reports](#the-reports)).

- A link to a source that has a page goes to that page. A link to a heading goes to the page that has the heading, with its id there. An address of this repository on GitHub (`https://github.com/evalmany/evalmany/blob/main/docs/design.md`, as the package READMEs write it) follows the same rule.
- A page that no repository file holds, such as `/comparison/`, is linked by its public address (`SITE_URL`, `BASE` and the route), so the link also works on GitHub. On the site it becomes a link of the site, and a page or a heading that does not exist fails the build.
- The comparison pages have no Markdown file. `scripts/comparison.mjs` at the root renders their Markdown from `docs/comparison.json` each time the pages are made, and the edit link of both pages goes to the JSON. `pnpm docs:comparison` writes only the comparison block of the root `README.md`.
- A link to a heading of the root README stays on the site when that heading has a page: `Why evalmany` and `Start here` on the home page, `Packages` (and `TypeScript` and `Python`) on `/reference/`, and `Requirements and install`, `Before the first release`, `Reports and CI` and `Use something else when` on their own pages. Any other README heading goes to GitHub.
- A link to the folder `examples/` goes to the examples index, which the generator writes from the READMEs: one row for each example, with the start of its README and its folder. The sidebar labels an example by its title, without the `Example: ` lead.
- A link to any other file or folder of the repository goes to that file or folder on GitHub.
- A link whose file or heading does not exist fails the build, with the file and the line. So does a link to an address that the site left (`RETIRED_ADDRESSES` in `scripts/repo.mjs`). A relative image fails it too: use an absolute address.
- A source starts with one `# Title` heading and has no other one.

### The Contracts section

`spec/README.md` is the one list of the contracts. Each of its `##` headings that has a table or a list is a group of the sidebar. A contract is a file `spec/<name>.md`, or the README of a folder of `spec/` (the judge and generation templates). Each contract that the index links is a page, `/spec/<name>/` or `/spec/<folder>/`, in the order of the links. The build fails when a contract is not in the index, or when the index links a file that is not a contract (`README.md`, `AGENTS.md` and `CLAUDE.md` are not). The template files and the fixtures stay on GitHub. The sidebar is read when `astro dev` starts: restart it after you change the index.

### The home page

`scripts/landing.mjs` extracts home page copy from the top of the root `README.md` by Markdown structure and fails the build if a required block is missing:

- Bold tagline under `# evalmany`, opening paragraph, and `Pre-release` blockquote.
- First `sh` block (install command), first `ts` block (example; leading `// file.ts` sets its title), caption paragraph (first inline code titles the terminal), and `text` block (output).
- Lists under `## Why evalmany` and `## Start here`. The "See the examples" button links to `/examples/minimal/`.

## The reports

A doc marks the place of a report with `<!-- report:start <name> -->` and `<!-- report:end -->`, and `scripts/reports.mjs` at the root (`pnpm docs:reports`) writes the Markdown report between them. The site shows that text as it is, because it is part of the source. The site adds the HTML report of the same history:

- `scripts/report-pages.mjs` runs the built `evalmany report` on each history that `REPORTS` of `scripts/reports.mjs` lists, when `astro dev` or `astro build` starts. It writes one self-contained file to `public/reports/<name>.html` (`/reports/<name>.html` on the site: the dev server of Astro does not serve the `index.html` of a folder) and puts a link back to the docs at its top. Git ignores `public/reports/`.
- After each block, `scripts/pages.mjs` adds a frame and a link to the report (`blockEdits` in `scripts/report-pages.mjs`). It wraps the text in `.report-text`, so wide tables scroll. `test/report-pages.test.mjs` checks frame targets and the back-link in a real report. The site build renders every history; `starlight-links-validator` checks page links.

Change the history, then run `pnpm docs:reports`. `pnpm check` fails when a block is out of date, and the site build fails when it cannot make a report (for example, when `pnpm build` has not run).

## llms.txt and the Markdown copies

`scripts/llms.mjs` makes the edition of the site for coding agents ([llmstxt.org](https://llmstxt.org/)) from the same pages, each time the pages are made. `astro build` writes it into `site/dist` at the end, and fails when a built page does not link its copy. `astro dev` does not serve these files.

| File                                       | What it holds                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `/<route>/index.md`                        | The Markdown copy of the docs page at `/<route>/`: its title and its source text, without report frames    |
| `/llms.txt`                                | A summary of the README, and a link to each copy with a note, in the groups of the sidebar                 |
| `/llms-typescript.txt`, `/llms-python.txt` | One file for one language: the four README pages, the guide and the package reference (no private package) |

- A link in a copy is an absolute address: the copy of a page, or the public address of what has no copy (the home page, a report).
- A bundle leaves out a guide page that is about the other language: a page whose title is that language, or that has its code and never names this one.
- A new page needs no edit here. A page that the sidebar does not name is in the "Other pages" section of `llms.txt`.
- The note of a link is the start of the page description. A description that is no sentence (a label such as "Goals") gives way to the first sentence of the page. To change a note, change the source.
- The build fails for a page with no sentence for its note, and for a README requirements table without the `Runner`, `Install` or `Run` column.
- Each docs page links its copy (`rel="alternate"`) and `llms.txt` (`rel="describedby"`) in its head.

`test/llms.test.mjs` checks that each page has a copy, that a copy keeps the code and the tables of its source, that each link of the edition goes to a file of the site, and what each bundle holds.

## Pages written in `site/`

- `src/pages/index.astro` is the home page. It is a page of its own, not a page of the docs, and it uses the layout of Starlight.
- `src/content/docs/blog/` is the blog (`starlight-blog`). It has no post now, and the plugin is not loaded, so the build has no `/blog/` page, header link or feed. A Markdown file in a subfolder counts as a post (`blog/2026/first.md`, `blog/second/index.md`). `blog/index.mdx` is the index, not a post. A post with `draft: true` does not turn the blog on. The first post without `draft: true` loads the plugin, the header link and the feed, and the build then checks the post's links.
  Restart `astro dev` after adding the first public post or removing the last one. Astro selects the blog plugin and its routes at startup. Production builds always read the current posts.
- `src/styles/custom.css` sets the accent color, `src/components/SiteTitle.astro` renders the text wordmark, `scripts/navigation.mjs` defines the sidebar, and `astro.config.mjs` wires the sidebar and plugins. All top-level groups in `scripts/navigation.mjs` start expanded (Design lists each design decision as a direct entry); the TypeScript and Python package lists and the groups of Contracts stay collapsed because each is a long list. Contributing is a single top-level page. The site loads no custom font, script, or analytics. Pagefind builds the search index (production build only).

## Publish the site

The live site is <https://evalmany.com/>: a Cloudflare Pages project (`evalmany`) that serves a local build, because the hosted `site.yml` workflow is disabled to avoid runner charges. `SITE_URL` and `BASE` in `scripts/repo.mjs` hold the address.

1. At the root of the repository, run `pnpm install && pnpm build`, then `pnpm --filter site build`.
2. Run `npx wrangler pages deploy site/dist --project-name evalmany --branch main`.

To publish with GitHub Pages instead, set the address before the first build, because the build writes it into every page:

1. In `scripts/repo.mjs`, set `SITE_URL` and `BASE` to the address that GitHub Pages gives the site, take that address out of `RETIRED_ADDRESSES` if it is there, and commit.
2. Make the repository public.
3. Turn on Pages with Actions as the source: `gh api -X POST repos/evalmany/evalmany/pages -f build_type=workflow`.
4. Enable `site.yml` only when hosted builds are intended. While enabled, it builds each pull request and each push to `main`.
5. Start the `site` workflow on `main`. The deploy job requires a public repository.

To move the site to another address, change `SITE_URL` and `BASE` in `scripts/repo.mjs`, add the old address to `RETIRED_ADDRESSES`, and run `pnpm docs:comparison`. The build then fails for each link to the old address in the Markdown of the repository, with its file and line: replace each one.
