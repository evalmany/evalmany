import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sidebar } from '../scripts/navigation.mjs';
import { BASE } from '../scripts/repo.mjs';

test('the expanded Start path leads from install to the first report', () => {
  assert.deepEqual(
    sidebar.map(({ label }) => label),
    ['Start', 'Guides', 'Reference', 'Examples', 'Evidence', 'Contributors'],
  );
  assert.equal(sidebar[0].collapsed, false);
  assert.deepEqual(sidebar[0].items, [
    { slug: 'before-the-first-release', label: 'Install' },
    { slug: 'guide', label: 'First eval' },
    { slug: 'reports-and-ci', label: 'First report' },
    { slug: 'guide/gate-a-pull-request', label: 'CI gate' },
  ]);
});

test('Dataset changes links directly to its CI gate procedure', () => {
  assert.deepEqual(
    sidebar[1].items.find(({ label }) => label === 'Dataset changes'),
    { link: '/guide/gate-a-pull-request/#dataset-changes', label: 'Dataset changes' },
  );
});

test('sidebar links start at the site root, because Starlight adds the base', () => {
  const links = [];
  const stack = [...sidebar];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.link !== undefined) links.push(item.link);
    if (Array.isArray(item.items)) stack.push(...item.items);
  }
  assert.ok(links.length > 0);
  for (const link of links) {
    assert.ok(link.startsWith('/') && !link.startsWith(`${BASE}/`), link);
  }
});

test('top-level groups and the guide lifecycle start expanded; long package lists stay collapsed', () => {
  assert.deepEqual(
    sidebar.map(({ label, collapsed }) => [label, collapsed]),
    [
      ['Start', false],
      ['Guides', false],
      ['Reference', false],
      ['Examples', false],
      ['Evidence', false],
      ['Contributors', false],
    ],
  );
  const guides = sidebar.find(({ label }) => label === 'Guides');
  assert.notEqual(guides.items.find(({ label }) => label === 'Eval lifecycle').collapsed, true);
  const reference = sidebar.find(({ label }) => label === 'Reference');
  assert.equal(reference.items.find(({ label }) => label === 'TypeScript').collapsed, true);
  assert.equal(reference.items.find(({ label }) => label === 'Python').collapsed, true);
  const contributors = sidebar.find(({ label }) => label === 'Contributors');
  assert.equal(
    contributors.items.find(({ label }) => label === 'Design decisions').collapsed,
    true,
  );
});
