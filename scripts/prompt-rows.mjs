// The rows of spec/fixtures/judge-prompts/metric-recipes.json: for each metric template, the prompts
// that the built judge sends for evidence that a person wrote. A row keeps its input columns (`id`,
// `version`, `rubric`, `evidence`, and for a metric that grades spans `spans` with the `transcript`
// that its prompt shows). Every other column comes from the template and the judge, so that a change
// of a template is one command, not an edit of `system`, `user` and a SHA-256 by hand. Both judge
// test suites read the rows and check them against their own judge. The pairwise template has a row
// of the kind `pairwise`, with the user prompt of each of its two calls.
import { createHash } from 'node:crypto';
import { canonicalJson } from '@trialkit/core/util';
import { metricJudge } from '@trialkit/judge';

/** Generic prompt rows keep input columns; their bytes and hashes come only from the template. */
export function genericPromptRows(current, templates) {
  return current.map(({ system: _system, user: _user, promptHash: _hash, ...row }) => {
    const template = templates.find(
      ({ id, version }) => id === (row.id ?? row.kind) && version === row.version,
    );
    if (!template)
      throw new Error(`the row for ${row.id ?? row.kind}@${row.version} has no template`);
    const vars = {
      rubric: row.rubric,
      input: typeof row.input === 'string' ? row.input : canonicalJson(row.input),
      output: row.output,
      expected: typeof row.expected === 'string' ? row.expected : '(none)',
      context: row.context,
      choices: Object.keys(row.choices ?? {})
        .map((label) => `- ${canonicalJson(label)}`)
        .join('\n'),
    };
    const fill = (text) => text.replace(/\{\{([^{}]*)\}\}/g, (_, name) => vars[name]);
    const system = fill(template.system);
    const user = fill(template.user);
    const promptHash = `sha256:${createHash('sha256').update(system, 'utf8').digest('hex')}`;
    return { ...row, system, user, promptHash };
  });
}

/** A template that compares two responses (it names `responseA`): the template of the pairwise judge. */
export const isPairwise = (template) => template.evidence?.includes('responseA') ?? false;

/** The columns that a person writes. The rest is made. */
const INPUT_COLUMNS = ['id', 'version', 'rubric', 'evidence', 'spans', 'transcript'];

/** `<id>@<version>`, the name that a score records for a template. */
export const nameOf = ({ id, version }) => `${id}@${version}`;

/**
 * The prompts that the judge of `template` sends for `rubric`, `evidence` and the recorded `spans`,
 * made with a fake model and no network. `promptHash` is the hash that the score records.
 */
export async function renderPrompt(template, { rubric, evidence, spans }) {
  const requests = [];
  const [label] = template.labels ?? [];
  const reply = label === undefined ? { reason: 'r', pass: true } : { reason: 'r', label };
  const model = {
    id: 'fixture:judge',
    async generate(request) {
      requests.push(request);
      return { text: JSON.stringify(reply), model: 'fixture' };
    },
  };
  const judge = metricJudge(
    { template },
    { model, rubric, ...(template.passRule === 'required' && { passLabel: () => true }) },
  );
  const score = await judge.score({
    evalCase: { id: 'case', input: 'input' },
    output: evidence,
    ctx: { signal: new AbortController().signal, addUsage() {} },
    ...(spans && { spans }),
  });
  const [system, user] = requests[0].messages.map((message) => message.content);
  return { system, user, promptHash: score.data.judge.promptHash, schema: template.schema };
}

/** The columns of a row that a person writes. */
const inputOf = (row) =>
  Object.fromEntries(
    INPUT_COLUMNS.filter((column) => Object.hasOwn(row, column)).map((column) => [
      column,
      row[column],
    ]),
  );

export const compareVersions = (left, right) => left.localeCompare(right, 'en', { numeric: true });

/**
 * The rows, and after the row of the newest older version a row for each template that has none:
 * it keeps the input columns of that row (rubric, evidence, spans and transcript) and has the new
 * version. A new version that cannot read this evidence is a problem of its row, which a person
 * then edits. A template with no older row is not helped.
 */
function withNewVersions(rows, templates) {
  const named = new Set(rows.map((row) => nameOf(row)));
  const following = new Map();
  for (const template of templates.filter((item) => !named.has(nameOf(item)))) {
    const older = rows
      .filter((row) => row.id === template.id && compareVersions(row.version, template.version) < 0)
      .sort((left, right) => compareVersions(left.version, right.version))
      .at(-1);
    if (older === undefined) continue;
    const copy = { ...inputOf(older), version: template.version };
    following.set(older, [...(following.get(older) ?? []), copy]);
  }
  return rows.flatMap((row) => [row, ...(following.get(row) ?? [])]);
}

/**
 * The rows for `rows` (the current content of the file) and the `templates` that have `evidence`
 * (the metric templates and the pairwise template): the rows in the order of the file, each with
 * its made columns, and a row that `withNewVersions` adds. It throws an Error that lists every
 * problem: a template without a row, a row without a template, a row that is listed twice, a row
 * that the judge refuses, and a `transcript` that its prompt does not show.
 */
export async function metricPromptRows(current, templates) {
  const rows = withNewVersions(current, templates);
  const byName = new Map(templates.map((template) => [nameOf(template), template]));
  const problems = [];
  const named = rows.map((row) => nameOf(row));
  for (const [name, template] of byName) {
    if (!named.includes(name)) {
      const kind = isPairwise(template) ? 'pairwise' : 'metric';
      problems.push(
        `no row for ${name}: add { "id", "version", "kind": "${kind}", "rubric", "evidence" } (and "spans" with its "transcript" for a metric that grades spans) to the rows, then run again`,
      );
    }
  }
  for (const [index, name] of named.entries()) {
    if (!byName.has(name)) problems.push(`the row for ${name} has no metric template`);
    else if (named.indexOf(name) !== index) problems.push(`${name} has two rows`);
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return Promise.all(rows.map((row) => madeRow(row, byName.get(nameOf(row)))));
}

async function madeRow(row, template) {
  const input = inputOf(row);
  const pairwise = isPairwise(template);
  let prompt;
  try {
    prompt = pairwise ? pairwisePrompts(template, input) : await renderPrompt(template, input);
  } catch (cause) {
    throw new Error(`${nameOf(row)}: the judge refuses the row: ${cause.message}`, { cause });
  }
  if (row.spans !== undefined && row.transcript === undefined) {
    throw new Error(`${nameOf(row)}: a row with spans needs the transcript that its prompt shows`);
  }
  if (row.transcript !== undefined && !prompt.user.includes(row.transcript)) {
    throw new Error(`${nameOf(row)}: the prompt does not show the transcript of the row`);
  }
  const { id, version, rubric, evidence, spans, transcript } = input;
  const { system, user, users, schema, promptHash } = prompt;
  return {
    id,
    kind: pairwise ? 'pairwise' : 'metric',
    version,
    rubric,
    evidence,
    ...(spans !== undefined && { spans, transcript }),
    choices: template.choices ?? null,
    system,
    ...(pairwise ? { users } : { user }),
    schema,
    promptHash,
  };
}

/**
 * The prompts of the two calls of the pairwise judge for `rubric` and `evidence`: the baseline as
 * response A, then the candidate. They follow from the template by the rules of
 * spec/judge-templates/README.md (one pass of replacement; `{{choices}}` lists the labels), not
 * from the judge, which always uses its built-in template: so one run writes the template and its
 * row. Both judge suites check that their judge sends these prompts.
 */
function pairwisePrompts(template, { rubric, evidence }) {
  const { request, baseline, candidate } = evidence ?? {};
  if (![rubric, request, baseline, candidate].every((text) => typeof text === 'string')) {
    throw new Error('a pairwise row needs a rubric and evidence with request, baseline, candidate');
  }
  const fill = (text, values) => text.replace(/\{\{([^{}]*)\}\}/g, (_, name) => values[name]);
  const choices = template.labels.map((label) => `- ${JSON.stringify(label)}`).join('\n');
  const system = fill(template.system, { rubric, choices });
  const users = [
    [baseline, candidate],
    [candidate, baseline],
  ].map(([responseA, responseB]) => fill(template.user, { request, responseA, responseB }));
  const promptHash = `sha256:${createHash('sha256').update(system, 'utf8').digest('hex')}`;
  return { system, users, promptHash, schema: template.schema };
}
