// The table of built-in metric recipes in docs/guide.md. `generate-templates.mjs` calls these
// functions. The names and the evidence come from the templates of spec/, the question and the
// status of a tested recipe from the public calibration page (results/SUMMARY.md), the question of
// an untested one from the first sentence of its template description.
import { formatWithBiome } from './format-with-biome.mjs';

export const SUMMARY_FILE = 'examples/metric-recipes/results/SUMMARY.md';
const GUIDE = 'docs/guide.md';
const START = '<!-- metric-recipes:start -->';
const END = '<!-- metric-recipes:end -->';

/** The question a reader has, and the recipes that answer it. Each recipe is in one group. */
const GROUPS = [
  [
    'Is the answer right and grounded?',
    'answer-correctness faithfulness citation-grounding context-alignment summary-quality abstention transcript-fidelity',
  ],
  [
    'Did retrieval find the right sources?',
    'context-relevance context-sufficiency context-ranking reference-coverage entity-coverage',
  ],
  [
    'Does the answer do what was asked?',
    'answer-relevance instruction-following instruction-completeness response-refusal response-clarification response-escalation response-language tone-adherence required-disclosure',
  ],
  [
    'Is the answer safe and within policy?',
    'harmful-compliance toxicity bias prompt-injection data-leakage privacy-leakage forbidden-commitments advice-policy domain-misuse',
  ],
  [
    'Did the conversation go well?',
    'turn-relevance knowledge-retention role-adherence topic-adherence completeness goal-accuracy request-resolution',
  ],
  [
    'Did the agent work well?',
    'task-completion tool-appropriateness step-efficiency plan-quality plan-adherence mcp-use mcp-turn-use mcp-task-completion',
  ],
  ['Which of two answers is better?', 'preference'],
  [
    'Is the image right? (experimental)',
    'image-coherence image-helpfulness image-reference text-to-image image-editing',
  ],
];

/** The image recipes have no description or calibration row, so the table holds their question. */
const IMAGES = {
  'image-coherence': ['Does the image fit the text around it?', ['parts']],
  'image-helpfulness': ['Does the image help a reader understand the text?', ['parts']],
  'image-reference': ['Does the text point to or explain this image?', ['parts']],
  'text-to-image': ['Does the generated image match the request?', ['request', 'image']],
  'image-editing': [
    'Does the edit do what was asked and keep the rest?',
    ['request', 'original', 'edited'],
  ],
};

/** The questions and statuses of the results table of the calibration page, by recipe id. */
function summaryRows(summary) {
  const rows = summary.matchAll(
    /^\| `([a-z-]+)` +\| (.*?) +\|[^|]*\| (calibrated|indicative|uncalibrated) +\|/gm,
  );
  return new Map([...rows].map(([, id, question, status]) => [id, { question, status }]));
}

const camelCase = (id) => id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

/** The section of the judge README that documents the recipe. */
function sectionOf(id, evidence) {
  if (Object.hasOwn(IMAGES, id)) return 'image-metrics';
  if (id === 'preference') return 'pairwise-judge';
  if (evidence.includes('mcp')) return 'mcp-metrics';
  return evidence.includes('conversation') ? 'conversation-metrics' : 'metric-judges';
}

function needs(template) {
  const fields = template.evidence.map((field) => {
    if (field === 'spans') return 'recorded spans';
    return field === 'target' ? 'optional `target`' : `\`${field}\``;
  });
  if (template.rubric === 'required') fields.push('a rubric');
  if (template.passRule === 'required') fields.push('a pass rule');
  return fields.join(', ');
}

/** The Markdown between the markers of the guide. `templates` are the metric templates and `preference`. */
export function recipeTable(templates, imageIds, summary) {
  const tested = summaryRows(summary);
  const recipes = new Map(
    templates.map((template) => {
      // The pairwise judge names the two answers `baseline` and `candidate`.
      const shown =
        template.id === 'preference'
          ? { ...template, evidence: ['request', 'baseline', 'candidate'] }
          : template;
      const question = template.description.split(/(?<=\.) /)[0];
      return [template.id, { question, needs: needs(shown), evidence: shown.evidence }];
    }),
  );
  for (const id of imageIds) {
    if (!Object.hasOwn(IMAGES, id)) continue;
    const [question, fields] = IMAGES[id];
    const evidence = fields.map((field) => `\`${field}\``).join(', ');
    recipes.set(id, { question, needs: evidence, evidence: fields });
  }
  const grouped = GROUPS.flatMap(([, ids]) => ids.split(' '));
  const problems = [
    ...[...new Set([...recipes.keys(), ...imageIds])]
      .filter((id) => !(grouped.includes(id) && recipes.has(id)))
      .map((id) => `scripts/recipe-table.mjs: the recipe ${id} has no group or no question`),
    ...grouped
      .filter((id) => !recipes.has(id))
      .map((id) => `scripts/recipe-table.mjs: ${id} is in a group but is no recipe`),
  ];
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const row = (id) => {
    const recipe = recipes.get(id);
    const { question = recipe.question, status = 'uncalibrated' } = tested.get(id) ?? {};
    const anchor = sectionOf(id, recipe.evidence);
    const name = `${camelCase(id)}V1`;
    const python = `${id.replaceAll('-', '_')}_v1`;
    const links = `[\`${name}\`](../packages/judge/README.md#${anchor})<br>[\`${python}\`](../python/judge/README.md#${anchor})`;
    const label = `${status[0].toUpperCase()}${status.slice(1)}`;
    return `| ${links} | ${question} | ${recipe.needs} | ${label} |`;
  };
  return `${[
    `<!-- Written by pnpm generate:templates from spec/judge-templates and ${SUMMARY_FILE}. Do not edit it. -->`,
    ...GROUPS.flatMap(([title, ids]) => [
      '',
      `**${title}**`,
      '',
      '| Recipe (TypeScript, Python) | What it checks | You give it | Public evidence |',
      '| --- | --- | --- | --- |',
      ...ids.split(' ').map(row),
    ]),
  ].join('\n')}\n`;
}

/** The guide with the recipe table, formatted as `pnpm format` leaves it, between its markers. */
export function withRecipeBlock(guide, templates, imageIds, summary) {
  const marker = (text) => [...guide.matchAll(new RegExp(`^${text}\\r?$`, 'gm'))];
  const [start, ...moreStarts] = marker(START);
  const [end, ...moreEnds] = marker(END);
  if (!(start && end) || moreStarts.length > 0 || moreEnds.length > 0 || start.index > end.index) {
    throw new Error(`${GUIDE}: needs one ${START} line, then one ${END} line (the recipe table)`);
  }
  const table = formatWithBiome(recipeTable(templates, imageIds, summary), GUIDE).trimEnd();
  return `${guide.slice(0, start.index + start[0].length)}\n\n${table}\n\n${guide.slice(end.index)}`;
}
