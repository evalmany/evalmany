export const sidebar = [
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
      { slug: 'guide/scorers-deterministic-first', label: 'Scoring' },
      { slug: 'guide/judges-for-free-text-with-a-calibration', label: 'Judges' },
      { slug: 'guide/calibrate-before-you-trust-a-judge', label: 'Judge calibration' },
      { slug: 'guide/optional-metric-recipes', label: 'Metric recipes' },
      { slug: 'guide/record-and-replay-model-replies', label: 'Record and replay' },
      // Starlight adds the base to a sidebar link, so the link starts at the site root.
      { link: '/guide/gate-a-pull-request/#dataset-changes', label: 'Dataset changes' },
      { slug: 'guide/agent-sessions', label: 'Agents and MCP' },
      { slug: 'guide/gate-a-config-change', label: 'Configuration comparisons' },
      { slug: 'guide/draft-cases-from-production-traces', label: 'Cases from traces' },
      { slug: 'reference/typescript/report-otel', label: 'Tracing and external reporters' },
      {
        label: 'Eval lifecycle',
        items: [
          { slug: 'guide/the-levels', label: 'Choose a test level' },
          { slug: 'guide/level-1-a-unit-test', label: 'Unit tests' },
          { slug: 'guide/level-2-a-component-eval', label: 'Component evals' },
          { slug: 'guide/errors-and-failures', label: 'Errors and failures' },
          { slug: 'guide/trial-policies', label: 'Trial policies' },
          { slug: 'guide/time-limits', label: 'Time limits' },
          { slug: 'guide/set-checks-and-thresholds', label: 'Set checks' },
          { slug: 'guide/ci-layout', label: 'CI layout' },
          { slug: 'guide/python', label: 'Python' },
          { slug: 'guide/cases-from-a-file', label: 'Cases from files' },
          { slug: 'guide/cases-from-a-database-or-api', label: 'Cases from a database or API' },
          { slug: 'guide/draft-cases-with-a-model', label: 'Draft cases with a model' },
          { slug: 'guide/level-3-a-black-box-eval', label: 'Black-box evals' },
          { slug: 'guide/choose-the-level', label: 'Debug an eval failure' },
        ],
      },
      { slug: 'migrating', label: 'Migrating' },
      { slug: 'comparison', label: 'Tool comparison' },
      { slug: 'comparison/deepeval-checklist', label: 'DeepEval metric checklist' },
      { slug: 'use-something-else-when', label: 'When to use something else' },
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
      { label: 'Calibration', items: [{ autogenerate: { directory: 'evidence/calibration' } }] },
    ],
  },
  {
    label: 'Contributors',
    collapsed: false,
    items: [
      { slug: 'contributing', label: 'Contributing' },
      {
        label: 'Design decisions',
        collapsed: true,
        items: [{ autogenerate: { directory: 'design' } }],
      },
      { slug: 'spec', label: 'Shared contracts' },
    ],
  },
];
