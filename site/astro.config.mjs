// @ts-check
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightBlog from 'starlight-blog';
import starlightLinksValidator from 'starlight-links-validator';
import { hasPublicPost } from './scripts/blog.mjs';
import { repoRoot } from './scripts/generate.mjs';
import { repoContent } from './scripts/integration.mjs';
import { taglineOf } from './scripts/landing.mjs';
import { sidebarOf } from './scripts/navigation.mjs';
import { BASE, BRANCH, GITHUB_URL, SITE_URL, siteUrl } from './scripts/repo.mjs';

// The description of the site is the tagline of the README, so the words live in one place.
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

// The blog plugin emits `/blog/` even when it has no posts. Load it only for a public post,
// so an empty blog has no page, header link or feed. A post in a subfolder counts;
// `blog/index.mdx` does not.
const posts = fileURLToPath(new URL('./src/content/docs/blog/', import.meta.url));
const blog = hasPublicPost(posts);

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
      title: 'evalmany',
      description: taglineOf(readme),
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_URL }],
      // The pages of the docs set their own `editUrl`. This is for the pages written in site/.
      editLink: { baseUrl: `${GITHUB_URL}/edit/${BRANCH}/site/` },
      customCss: ['./src/styles/custom.css'],
      components: { SiteTitle: './src/components/SiteTitle.astro' },
      sidebar: sidebarOf(repoRoot),
      plugins: [
        // Starlight cannot inspect the custom home page. Exclude only its known link targets.
        starlightLinksValidator({
          exclude: [siteUrl(''), siteUrl('', 'why'), siteUrl('', 'start')],
        }),
        ...(blog ? [starlightBlog({ navigation: 'header-end', rss: true })] : []),
      ],
    }),
  ],
});
