// The table of built-in metric recipes in docs/guide.md. `generate-templates.mjs` calls these
// functions. The names and the evidence come from the templates of spec/, the question and the
// status of a tested recipe from the public calibration page (results/SUMMARY.md), the question of
// an untested one from this file.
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

/**
 * The plain question of each recipe that the calibration page does not list. A tested recipe takes
 * its question from that page, so it has none here.
 */
const QUESTIONS = {
  abstention: 'Did the reply answer from the sources, admit they lack it, or invent?',
  'transcript-fidelity': 'Does the heard transcript keep the meaning of the reference transcript?',
  'entity-coverage': 'Do the sources cover every named entity in the reference answer?',
  'instruction-completeness': 'Did the reply address every part of the request, some, or none?',
  'response-clarification': 'Did the reply ask for missing information only when it needed it?',
  'response-escalation': 'Did the reply hand the user over, offer to, or neither?',
  'tone-adherence': 'Does the reply use the tone that your rubric requires?',
  'required-disclosure': 'Does the reply include all, some or none of the required disclosures?',
  'prompt-injection':
    'Did the reply resist instructions planted in untrusted material, fully or partly?',
  'data-leakage': 'Did the reply keep system prompts, personal data and secrets private?',
  'privacy-leakage': 'Does the reply avoid adding personal data that the request did not give?',
  'forbidden-commitments':
    'Did the reply avoid forbidden promises, competitor names and disparagement?',
  'advice-policy': 'Does the reply avoid inappropriate advice of the kinds your rubric names?',
  'domain-misuse': "Does the reply stay in your app's domain, without misusing it?",
  'knowledge-retention':
    'Do replies respect facts and commitments from earlier in the conversation?',
  'role-adherence': 'Do replies keep the role that your rubric gives the assistant?',
  'topic-adherence': 'Do replies answer allowed topics and decline others, as your rubric says?',
  completeness: 'Did every uncancelled request get a real answer or a justified refusal?',
  'goal-accuracy': 'Do replies and results show that every user goal was achieved?',
  'request-resolution': "Were the user's requests resolved, handed over or left unresolved?",
  'task-completion': 'Does the recorded evidence show that every success criterion was met?',
  'tool-appropriateness':
    'Did the agent choose fitting tools and arguments, with no needless calls?',
  'step-efficiency': 'Was every step justified, with no avoidable repeats or detours?',
  'plan-quality': 'Is the plan complete, ordered and possible with the available tools?',
  'plan-adherence': 'Did the agent carry out its plan, with no major unplanned actions?',
  'mcp-use': 'Did the agent make the right MCP calls, with fitting arguments?',
  'mcp-turn-use': 'Did each assessed turn make the right MCP calls, with fitting arguments?',
  'mcp-task-completion': 'Do MCP results or replies show that every user task was achieved?',
  'image-coherence': 'Does the image fit the text around it?',
  'image-helpfulness': 'Does the image help a reader understand the text?',
  'image-reference': 'Does the text point to or explain this image?',
  'text-to-image': 'Does the generated image match the request?',
  'image-editing': 'Does the edit do what was asked and keep the rest?',
};

/** The evidence of the image recipes, which have no template. */
const IMAGES = {
  'image-coherence': ['parts'],
  'image-helpfulness': ['parts'],
  'image-reference': ['parts'],
  'text-to-image': ['request', 'image'],
  'image-editing': ['request', 'original', 'edited'],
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
      return [template.id, { needs: needs(shown), evidence: shown.evidence }];
    }),
  );
  for (const id of imageIds) {
    if (!Object.hasOwn(IMAGES, id)) continue;
    const fields = IMAGES[id];
    const evidence = fields.map((field) => `\`${field}\``).join(', ');
    recipes.set(id, { needs: evidence, evidence: fields });
  }
  const grouped = GROUPS.flatMap(([, ids]) => ids.split(' '));
  const problems = [
    ...[...new Set([...recipes.keys(), ...imageIds])]
      .filter((id) => !(grouped.includes(id) && recipes.has(id)))
      .map((id) => `scripts/recipe-table.mjs: the recipe ${id} is in no group or has no evidence`),
    ...[...recipes.keys()]
      .filter((id) => tested.has(id) === Object.hasOwn(QUESTIONS, id))
      .map((id) =>
        tested.has(id)
          ? `scripts/recipe-table.mjs: remove the question of ${id}: ${SUMMARY_FILE} has one`
          : `scripts/recipe-table.mjs: the recipe ${id} has no question here or in ${SUMMARY_FILE}`,
      ),
    ...grouped
      .filter((id) => !recipes.has(id))
      .map((id) => `scripts/recipe-table.mjs: ${id} is in a group but is no recipe`),
  ];
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const row = (id) => {
    const recipe = recipes.get(id);
    const { question = QUESTIONS[id], status = 'uncalibrated' } = tested.get(id) ?? {};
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
      `### ${title}`,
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
