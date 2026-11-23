import { defineCollection } from 'astro:content';
import { fileURLToPath } from 'node:url';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
import { glob } from 'astro/loaders';
import { blogSchema } from 'starlight-blog/schema';
import { hasPublicPost } from '../scripts/blog.mjs';

const posts = fileURLToPath(new URL('./content/docs/blog/', import.meta.url));
// Exclude the blog at the source so dev watcher updates use the same rule as builds.
const loader = hasPublicPost(posts)
  ? docsLoader()
  : glob({
      base: './src/content/docs',
      pattern: ['**/[^_]*.{markdown,mdown,mkdn,mkd,mdwn,md,mdx}', '!blog/**'],
    });

export const collections = {
  docs: defineCollection({
    loader,
    schema: docsSchema({ extend: (context) => blogSchema(context) }),
  }),
};
