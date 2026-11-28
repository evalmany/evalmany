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
    { slug: 'guide/gate-a-pull-request', label: 'CI gate' },
    { slug: 'guide/history-and-reports', label: 'Reports' },
  ]);
});

test('Dataset changes links directly to its CI gate procedure', () => {
  assert.deepEqual(
    sidebar[1].items.find(({ label }) => label === 'Dataset changes'),
    {
      link: `${BASE}/guide/gate-a-pull-request/#dataset-changes`,
      label: 'Dataset changes',
    },
  );
});
