import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repoRoot } from '../scripts/generate.mjs';
import { sidebarOf } from '../scripts/navigation.mjs';
import { BASE } from '../scripts/repo.mjs';
import { contractsOnDisk } from './contract-files.mjs';

const sidebar = sidebarOf(repoRoot);

test('the expanded Start path leads from install to the first report', () => {
  assert.deepEqual(
    sidebar.map(({ label }) => label),
    [
      'Start',
      'Guides',
      'Compare and migrate',
      'Design',
      'Contracts',
      'Reference',
      'Examples',
      'Evidence',
      'Contributing',
    ],
  );
  assert.equal(sidebar[0].collapsed, false);
  assert.deepEqual(sidebar[0].items, [
    { slug: 'requirements-and-install', label: 'Requirements and install' },
    { slug: 'guide', label: 'First eval' },
    { slug: 'reports-and-ci', label: 'First report' },
    { slug: 'guide/gate-a-pull-request', label: 'CI gate' },
  ]);
});

test('Guides organizes pages into four focused groups and Datasets keeps Dataset changes link', () => {
  assert.deepEqual(
    sidebar[1].items.map(({ label }) => label),
    ['Writing evals', 'Scoring and judges', 'Reliability and CI', 'Datasets'],
  );
  const datasets = sidebar[1].items.find(({ label }) => label === 'Datasets');
  assert.deepEqual(
    datasets.items.find(({ label }) => label === 'Dataset changes'),
    { link: '/guide/gate-a-pull-request/#dataset-changes', label: 'Dataset changes' },
  );
});

test('Scoring and judges links the red-team guide section', () => {
  const scoring = sidebar[1].items.find(({ label }) => label === 'Scoring and judges');
  assert.deepEqual(
    scoring.items.find(({ label }) => label === 'Red teaming'),
    { slug: 'guide/red-team-your-app-with-your-own-attacks', label: 'Red teaming' },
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
    assert.ok(link.startsWith('/') && !link.startsWith('//'), link);
    if (BASE) assert.ok(!link.startsWith(`${BASE}/`), link);
  }
});

test('top-level groups and guide subgroups start expanded; long package lists stay collapsed', () => {
  assert.deepEqual(
    sidebar
      .filter(({ items }) => items !== undefined)
      .map(({ label, collapsed }) => [label, collapsed]),
    [
      ['Start', false],
      ['Guides', false],
      ['Compare and migrate', false],
      ['Design', false],
      ['Contracts', false],
      ['Reference', false],
      ['Examples', false],
      ['Evidence', false],
    ],
  );
  const guides = sidebar.find(({ label }) => label === 'Guides');
  for (const group of guides.items) {
    assert.notEqual(group.collapsed, true, `${group.label} starts expanded`);
  }
  const reference = sidebar.find(({ label }) => label === 'Reference');
  assert.equal(reference.items.find(({ label }) => label === 'TypeScript').collapsed, true);
  assert.equal(reference.items.find(({ label }) => label === 'Python').collapsed, true);
  const contracts = sidebar.find(({ label }) => label === 'Contracts');
  for (const group of contracts.items.slice(1)) {
    assert.equal(group.collapsed, true, `${group.label} is a long list`);
  }
});

test('Design lists the design decisions as direct entries; Contributing is a single page at the end', () => {
  const design = sidebar.find(({ label }) => label === 'Design');
  assert.deepEqual(design.items, [{ autogenerate: { directory: 'design' } }]);
  assert.deepEqual(sidebar.at(-1), { slug: 'contributing', label: 'Contributing' });
  assert.ok(!sidebar.some(({ label }) => label === 'Contributors'));
  // A page has one place in the sidebar: the Design group lists the design pages.
  const slugs = [];
  const stack = [...sidebar];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.slug !== undefined) slugs.push(item.slug);
    if (Array.isArray(item.items)) stack.push(...item.items);
  }
  assert.equal(new Set(slugs).size, slugs.length);
});

test('Contracts has the overview, then each contract of spec/ once', () => {
  const contracts = sidebar.find(({ label }) => label === 'Contracts');
  assert.deepEqual(contracts.items[0], { slug: 'spec', label: 'Overview' });
  const listed = contracts.items.slice(1).flatMap(({ items }) => items.map(({ slug }) => slug));
  const { files, folders } = contractsOnDisk(repoRoot);
  const present = [...files.map((file) => file.replace(/\.md$/, '')), ...folders];
  assert.ok(present.includes('spec/judge-templates') && present.includes('spec/values'));
  assert.deepEqual(listed.toSorted(), present.toSorted());
});
