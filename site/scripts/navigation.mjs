import { contractRoute, readContracts } from './contracts.mjs';

/** The sidebar of the docs, with the contracts of the repository at `root`. */
export const sidebarOf = (root) => [
  {
    label: 'Start',
    collapsed: false,
    items: [
      { slug: 'before-the-first-release', label: 'Install' },
      { slug: 'guide', label: 'First eval' },
      { slug: 'reports-and-ci', label: 'First report' },
      { slug: 'guide/gate-a-pull-request', label: 'CI gate' },
    ],
  },
  {
    label: 'Guides',
    collapsed: false,
    items: [
      {
        label: 'Writing evals',
        collapsed: false,
        items: [
          { slug: 'guide/testing-levels', label: 'Testing levels' },
          { slug: 'guide/level-2-a-component-eval', label: 'Component evals' },
          { slug: 'guide/level-3-a-black-box-eval', label: 'Black-box evals' },
          { slug: 'guide/python', label: 'Python' },
        ],
      },
      {
        label: 'Scoring and judges',
        collapsed: false,
        items: [
          { slug: 'guide/scorers-deterministic-first', label: 'Scorers' },
          { slug: 'guide/judges-for-free-text-with-a-calibration', label: 'Judges' },
          { slug: 'guide/calibrate-before-you-trust-a-judge', label: 'Judge calibration' },
          { slug: 'guide/optional-metric-recipes', label: 'Metric recipes' },
          { slug: 'guide/agent-sessions', label: 'Agents and MCP' },
          { slug: 'guide/red-team-your-app-with-your-own-attacks', label: 'Red teaming' },
        ],
      },
      {
        label: 'Reliability and CI',
        collapsed: false,
        items: [
          { slug: 'guide/errors-and-failures', label: 'Errors and failures' },
          { slug: 'guide/debug-a-failure', label: 'Debug a failure' },
          { slug: 'guide/diagnose-a-local-eval-result', label: 'Diagnose a result' },
          { slug: 'guide/trial-policies', label: 'Trial policies' },
          { slug: 'guide/time-limits', label: 'Time limits' },
          { slug: 'guide/set-checks-and-thresholds', label: 'Set checks' },
          { slug: 'guide/record-and-replay-model-replies', label: 'Record and replay' },
          { slug: 'guide/ci-layout', label: 'CI layout' },
          { slug: 'guide/history-and-reports', label: 'History and reports' },
          { slug: 'guide/keep-private-data-out-of-recorded-runs', label: 'Private data' },
          { slug: 'guide/external-reporters', label: 'External reporters' },
        ],
      },
      {
        label: 'Datasets',
        collapsed: false,
        items: [
          { slug: 'guide/load-cases', label: 'Load cases' },
          { slug: 'guide/draft-cases', label: 'Draft cases' },
          // Starlight adds the base to a sidebar link, so the link starts at the site root.
          { link: '/guide/gate-a-pull-request/#dataset-changes', label: 'Dataset changes' },
        ],
      },
    ],
  },
  {
    label: 'Compare and migrate',
    collapsed: false,
    items: [
      { slug: 'migrating', label: 'Migrating' },
      { slug: 'comparison', label: 'Tool comparison' },
      { slug: 'comparison/deepeval-checklist', label: 'DeepEval metric checklist' },
      { slug: 'use-something-else-when', label: 'When to use something else' },
    ],
  },
  { label: 'Design', collapsed: false, items: [{ autogenerate: { directory: 'design' } }] },
  {
    label: 'Contracts',
    collapsed: false,
    items: [
      { slug: 'spec', label: 'Overview' },
      // One group for each section of the index (spec/README.md), with its contracts in index order.
      ...readContracts(root).map(({ title, files }) => ({
        label: title,
        collapsed: true,
        items: files.map((file) => ({ slug: contractRoute(file) })),
      })),
    ],
  },
  {
    label: 'Reference',
    collapsed: false,
    items: [
      { slug: 'requirements-and-install', label: 'Requirements and package install' },
      { slug: 'reference', label: 'Packages' },
      {
        label: 'TypeScript',
        collapsed: true,
        items: [{ autogenerate: { directory: 'reference/typescript' } }],
      },
      {
        label: 'Python',
        collapsed: true,
        items: [{ autogenerate: { directory: 'reference/python' } }],
      },
    ],
  },
  { label: 'Examples', collapsed: false, items: [{ autogenerate: { directory: 'examples' } }] },
  {
    label: 'Evidence',
    collapsed: false,
    items: [
      { slug: 'guide/what-a-reviewer-sees-on-a-pull-request', label: 'Read a PR outcome' },
      { slug: 'evidence/pr-outcomes', label: 'Full PR comments' },
      { slug: 'guide/an-example-report', label: 'Model-comparison report' },
      { slug: 'evidence/calibration', label: 'Calibration results' },
    ],
  },
  { slug: 'contributing', label: 'Contributing' },
];
