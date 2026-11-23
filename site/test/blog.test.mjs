import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { watch } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasPublicPost } from '../scripts/blog.mjs';

function blog() {
  const root = mkdtempSync(join(tmpdir(), 'trialkit-blog-'));
  return {
    root,
    file(name, text) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    remove() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('a nested post is public and the blog index is not', () => {
  const dir = blog();
  try {
    assert.equal(hasPublicPost(dir.root), false);
    assert.equal(hasPublicPost(join(dir.root, 'missing')), false);
    dir.file('index.mdx', '# Blog\n');
    assert.equal(hasPublicPost(dir.root), false);
    dir.file('top.md', '---\ndraft: true # not public\n---\n\n# Draft\n');
    assert.equal(hasPublicPost(dir.root), false);
    dir.file('2026/first.md', '# First\n');
    assert.equal(hasPublicPost(dir.root), true);
    assert.equal(hasPublicPost(`${dir.root}/`), true);
  } finally {
    dir.remove();
  }
});

test('invalid frontmatter identifies the post and preserves the parse error', () => {
  const dir = blog();
  try {
    dir.file('broken.md', '---\ntitle: [\n---\n');
    assert.throws(
      () => hasPublicPost(dir.root),
      (error) => {
        assert.ok(error.message.includes(join(dir.root, 'broken.md')));
        assert.equal(error.cause?.name, 'YAMLParseError');
        return true;
      },
    );
  } finally {
    dir.remove();
  }
});

test('a nested index.md is a post and a draft is not', () => {
  const dir = blog();
  try {
    dir.file('second/index.md', '# Post\n');
    assert.equal(hasPublicPost(dir.root), true);
    dir.file('second/index.md', '---\ndraft: true\n---\n\n# Post\n');
    assert.equal(hasPublicPost(dir.root), false);
    dir.file('note.mdx', 'Hello\n');
    assert.equal(hasPublicPost(dir.root), true);
  } finally {
    dir.remove();
  }
});

test('a watched edit to a lone blog index does not publish a route', async () => {
  const site = join(import.meta.dirname, '..');
  const root = mkdtempSync(join(site, '.blog-build-'));
  try {
    mkdirSync(join(root, 'src/content/docs/blog'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    copyFileSync(join(site, 'scripts/blog.mjs'), join(root, 'scripts/blog.mjs'));
    copyFileSync(join(site, 'src/content.config.ts'), join(root, 'src/collections.ts'));
    // Acknowledge the actual file change only after the content loader finishes handling it.
    writeFileSync(
      join(root, 'src/content.config.ts'),
      `
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collections } from './collections';
const loader = collections.docs.loader;
const load = loader.load.bind(loader);
loader.load = async context => {
  const watcher = context.watcher;
  if (!watcher) return load(context);
  return load({ ...context, watcher: {
    add: watcher.add.bind(watcher),
    on(event, handler) {
      watcher.on(event, async (file, ...rest) => {
        await handler(file, ...rest);
        if (event === 'change' && resolve(file) === ${JSON.stringify(join(root, 'src/content/docs/blog/index.mdx'))})
          writeFileSync(${JSON.stringify(join(root, 'processed'))}, JSON.stringify(context.store.has('blog')));
      });
    },
  } });
};
export { collections };
`,
    );
    writeFileSync(
      join(root, 'astro.config.mjs'),
      `import starlight from '@astrojs/starlight';
export default { integrations: [starlight({ title: 'Blog test' })] };`,
    );
    writeFileSync(join(root, 'src/content/docs/guide.md'), '---\ntitle: Guide\n---\n');
    writeFileSync(join(root, 'src/content/docs/blog/index.mdx'), '---\ntitle: Blog\n---\n');
    const cli = join(
      dirname(fileURLToPath(import.meta.resolve('astro/package.json'))),
      'bin/astro.mjs',
    );
    execFileSync(process.execPath, [cli, 'build'], { cwd: root, stdio: 'pipe' });
    assert.equal(existsSync(join(root, 'dist/guide/index.html')), true);
    assert.equal(existsSync(join(root, 'dist/blog/index.html')), false);
    const { dev } = await import('astro');
    const server = await dev({ root, logLevel: 'silent', server: { host: '127.0.0.1', port: 0 } });
    try {
      const base = `http://127.0.0.1:${server.address.port}`;
      assert.equal((await fetch(`${base}/guide/`)).status, 200);
      const events = watch(root, { signal: AbortSignal.timeout(30_000) });
      try {
        const processed = async () => {
          for await (const { filename } of events) if (filename === 'processed') return;
        };
        const done = processed();
        writeFileSync(join(root, 'src/content/docs/blog/index.mdx'), '---\ntitle: Edited\n---\n');
        await done;
        assert.equal(readFileSync(join(root, 'processed'), 'utf8'), 'false');
        assert.equal((await fetch(`${base}/blog/`)).status, 404);
      } finally {
        await events.return();
      }
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
