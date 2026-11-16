// The rows of spec/fixtures/judge-prompts/metric-recipes.json: for each metric template, the prompts
// that the built judge sends for evidence that a person wrote. A row keeps its input columns (`id`,
// `version`, `rubric`, `evidence`, and for a metric that grades spans `spans` with the `transcript`
// that its prompt shows). Every other column comes from the template and the judge, so that a change
// of a template is one command, not an edit of `system`, `user` and a SHA-256 by hand. Both judge
// test suites read the rows and check them against their own judge.
import { metricJudge } from '@trialkit/judge';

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
  const judge = metricJudge({ template }, { model, rubric });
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

const compareVersions = (left, right) => left.localeCompare(right, 'en', { numeric: true });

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
 * The rows for `rows` (the current content of the file) and the metric `templates` (those with
 * `evidence`): the rows in the order of the file, each with its made columns, and a row that
 * `withNewVersions` adds. It throws an Error that lists every problem: a template without a row, a
 * row without a template, a row that is listed twice, a row that the judge refuses, and a
 * `transcript` that its prompt does not show.
 */
export async function metricPromptRows(current, templates) {
  const rows = withNewVersions(current, templates);
  const byName = new Map(templates.map((template) => [nameOf(template), template]));
  const problems = [];
  const named = rows.map((row) => nameOf(row));
  for (const name of byName.keys()) {
    if (!named.includes(name)) {
      problems.push(
        `no row for ${name}: add { "id", "version", "kind": "metric", "rubric", "evidence" } (and "spans" with its "transcript" for a metric that grades spans) to the rows, then run again`,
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
  let prompt;
  try {
    prompt = await renderPrompt(template, input);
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
  return {
    id,
    kind: 'metric',
    version,
    rubric,
    evidence,
    ...(spans !== undefined && { spans, transcript }),
    choices: template.choices ?? null,
    system: prompt.system,
    user: prompt.user,
    schema: prompt.schema,
    promptHash: prompt.promptHash,
  };
}
