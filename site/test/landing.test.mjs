import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLanding, taglineOf } from '../scripts/landing.mjs';

const readme = `# trialkit

**The tagline.**

The first paragraph, with \`code\`, **bold** text, and [a link](docs/guide.md).

> Pre-release: nothing is public yet.

\`\`\`sh
npm install trialkit
\`\`\`

\`\`\`ts
// example.test.ts
const x = 1 < 2;
\`\`\`

A caption with [a folder](examples/minimal):

\`\`\`text
 ✓ passed
\`\`\`

## Why trialkit

- **First reason.** The \`first\` text.
- **Second reason.** The second text, with 1 < 2 and "quotes" in \`code <b>\`.

## Start here

- [Guide](docs/guide.md): read it.
- [\`examples/minimal\`](examples/minimal): run it.

## Other

Text.
`;

const resolve = (from, url) => `RESOLVED(${from},${url})`;

test('the landing page reads each part of the README by its shape', () => {
  const page = readLanding(readme, resolve);
  assert.equal(page.tagline, 'The tagline.');
  assert.equal(
    page.intro,
    'The first paragraph, with <code>code</code>, <strong>bold</strong> text, and <a href="RESOLVED(README.md,docs/guide.md)">a link</a>.',
  );
  assert.equal(page.prerelease, 'Pre-release: nothing is public yet.');
  assert.equal(page.install, 'npm install trialkit');
  assert.deepEqual(page.example, { title: 'example.test.ts', code: 'const x = 1 < 2;' });
  assert.equal(
    page.caption,
    'A caption with <a href="RESOLVED(README.md,examples/minimal)">a folder</a>:',
  );
  assert.equal(page.output, ' ✓ passed');
  assert.equal(page.outputTitle, '');
  assert.deepEqual(page.why, [
    { title: 'First reason', text: 'The <code>first</code> text.' },
    {
      title: 'Second reason',
      text: 'The second text, with 1 &lt; 2 and &quot;quotes&quot; in <code>code &lt;b&gt;</code>.',
    },
  ]);
  assert.equal(page.start.length, 2);
  assert.match(
    page.start[1],
    /^<a href="RESOLVED\(README\.md,examples\/minimal\)"><code>examples\/minimal<\/code><\/a>: run it\.$/,
  );
});

test('the output title is the first code span of the caption', () => {
  const page = readLanding(
    readme.replace('A caption with [a folder](examples/minimal):', 'Run with `npx vitest run`.'),
    resolve,
  );
  assert.equal(page.outputTitle, 'npx vitest run');
});

test('the site description is the tagline', () => {
  assert.equal(taglineOf(readme), 'The tagline.');
});

test('a README that lacks a part fails with a message that names it', () => {
  const change =
    (from, to = '') =>
    () =>
      readLanding(readme.replace(from, to), resolve);
  assert.throws(change('**The tagline.**\n\n'), /needs a bold tagline after the title/);
  assert.throws(change('> Pre-release: nothing is public yet.\n\n'), /needs a pre-release note/);
  assert.throws(change('```sh\nnpm install trialkit\n```\n\n'), /needs a ```sh block/);
  assert.throws(change('## Why trialkit', '## Elsewhere'), /needs a "## Why trialkit" section/);
  assert.throws(change('## Start here', '## Elsewhere'), /needs a "## Start here" section/);
  assert.throws(change('**First reason.** '), /needs a bold lead-in in each "Why trialkit" item/);
});

test('the landing page refuses markup that it cannot show', () => {
  assert.throws(
    () => readLanding(readme.replace('with `code`', 'with ![image](a.png)'), resolve),
    /cannot show a "image" in its text/,
  );
});
