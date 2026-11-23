// @ts-check
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightBlog from 'starlight-blog';
import starlightLinksValidator from 'starlight-links-validator';
import { repoContent } from './scripts/integration.mjs';
import { taglineOf } from './scripts/landing.mjs';
import { BASE, BRANCH, GITHUB_URL, SITE_URL, siteUrl } from './scripts/repo.mjs';

// The description of the site is the tagline of the README, so the words live in one place.
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

// A draft post is not built, and a blog with no post is a blank page. So the header links to the
// blog, and the blog has a feed, only when a post is public: remove `draft: true` from the post.
const posts = new URL('./src/content/docs/blog/', import.meta.url);
/** @param {string} name */
const isPublic = (name) => {
  if (!/\.mdx?$/.test(name)) return false;
  const text = readFileSync(new URL(name, posts), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return !/^draft:\s*true\s*$/m.test(frontmatter);
};
const hasPublicPost = existsSync(posts) && readdirSync(posts).some(isPublic);

export default defineConfig({
  site: SITE_URL,
  base: BASE,
  vite: {
    // Starlight imports `satteri`, which loads a native binding (`@bruits/satteri-<platform>`).
    // Bundled, it looks for the binding from `dist/`, where pnpm's layout has no such package. Keep
    // it external, so that Node loads it from its own folder. `satteri` is a dependency of site/
    // for this reason: Vite bundles any package that the project does not list.
    ssr: { external: ['satteri'] },
  },
  integrations: [
    // First: it makes the pages from the Markdown of the repository (docs/, the READMEs).
    repoContent(),
    starlight({
      title: 'trialkit',
      description: taglineOf(readme),
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_URL }],
      // The pages of the docs set their own `editUrl`. This is for the pages written in site/.
      editLink: { baseUrl: `${GITHUB_URL}/edit/${BRANCH}/site/` },
      customCss: ['./src/styles/custom.css'],
      components: { SiteTitle: './src/components/SiteTitle.astro' },
      sidebar: [
        { label: 'Guide', collapsed: true, items: [{ autogenerate: { directory: 'guide' } }] },
        {
          label: 'Examples',
          collapsed: true,
          items: [{ autogenerate: { directory: 'examples' } }],
        },
        { slug: 'migrating', label: 'Migrating' },
        { slug: 'comparison', label: 'Tool comparison' },
        { slug: 'comparison/deepeval-checklist', label: 'DeepEval metric checklist' },
        {
          label: 'Reference',
          collapsed: true,
          items: [
            { slug: 'reference', label: 'Packages' },
            {
              label: 'TypeScript',
              items: [{ autogenerate: { directory: 'reference/typescript' } }],
            },
            { label: 'Python', items: [{ autogenerate: { directory: 'reference/python' } }] },
          ],
        },
        { label: 'Design', collapsed: true, items: [{ autogenerate: { directory: 'design' } }] },
        { slug: 'contributing', label: 'Contributing' },
      ],
      plugins: [
        // Fails the build for a link to a page or a heading that does not exist, and for a link to
        // a file that the build did not make (the HTML reports). It cannot check a link to the home
        // page (a page of its own, not a page of the docs), so it skips those.
        starlightLinksValidator({ exclude: [siteUrl('')] }),
        starlightBlog({ navigation: hasPublicPost ? 'header-end' : 'none', rss: hasPublicPost }),
      ],
    }),
  ],
});
