// Assembles the metric templates of spec/judge-templates from the shared parts (parts.yaml) and one
// definition per metric (metrics/<id>.yaml), and writes <id>.v<version>.json. A released file never
// changes: when the assembly of a metric differs from its file, the metric needs a new version.
// generate-templates.mjs calls it first; scripts/test/assemble-templates.test.mjs runs the check.
// The sources are YAML so that a person can edit the text; the output stays JSON, the one format
// that both languages load.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';

const METRIC_KEYS = [
  'id',
  'version',
  'description',
  'output',
  'evidence',
  'rubric',
  'choices',
  'definition',
];
const ID = /^[A-Za-z0-9_-]+$/;
const VERSION = /^[1-9][0-9]*$/;

/** The template that the parts and one metric definition give, in the format of a template file. */
export function assembleTemplate(parts, metric) {
  const { id, version, description, output, evidence, rubric, choices, definition } = metric;
  const reply = parts.outputs[output];
  const evidenceLines = evidence.map((field) => `- <${field}>: ${parts.evidence[field]}`);
  const system = [
    parts.preamble.replaceAll('{id}', id),
    `${parts.definitionHeader}\n${definition}`,
    [parts.evidenceHeader, ...evidenceLines, parts.trust].join('\n'),
    `${parts.rubricHeader}\n{{rubric}}`,
    ...(output === 'choice' ? [`${reply.choicesHeader}\n{{choices}}`] : []),
    reply.closing,
  ].join('\n\n');
  const user = [
    ...evidence.map((field) => `<${field}>\n{{${field}}}\n</${field}>`),
    parts.userClosing,
  ].join('\n\n');
  return {
    id,
    version,
    description,
    system,
    user,
    output,
    requires: [],
    labels: choices === undefined ? [] : Object.keys(choices),
    evidence,
    rubric,
    ...(choices !== undefined && { choices }),
    schema: reply.schema,
  };
}

/**
 * Assembles each metric of `specDir`, the URL of spec/judge-templates/. Writes the file of each new
 * version and returns the names of the written files. With `check`, it writes nothing. It throws an
 * Error that lists every problem, and then writes nothing: no metric definition at all, a metric
 * definition that is not valid, a file with a newer version than its metric, a released file that
 * differs from its assembly, and with `check`, a missing file.
 */
export function assembleTemplates(specDir, { check = false } = {}) {
  const context = {
    specDir,
    check,
    files: readdirSync(specDir),
    parts: readYaml(new URL('parts.yaml', specDir)),
  };
  const names = readdirSync(new URL('metrics/', specDir)).sort();
  // A check that assembled nothing must not pass.
  if (names.length === 0) throw new Error('metrics/ has no metric definition');
  const results = names.map((name) => assembleMetric(context, name));
  const problems = results.flatMap(({ problem }) => (problem === undefined ? [] : [problem]));
  if (problems.length > 0) throw new Error(problems.join('\n'));
  const pending = results.filter(({ file }) => file !== undefined);
  for (const { file, template } of pending) {
    writeFileSync(new URL(file, specDir), `${JSON.stringify(template, null, 2)}\n`);
  }
  return pending.map(({ file }) => file);
}

/** For the file `name` of metrics/: its problem, the template file to write, or nothing to do. */
function assembleMetric({ specDir, check, files, parts }, name) {
  if (!name.endsWith('.yaml')) return { problem: `metrics/${name}: not a .yaml file` };
  const metric = readYaml(new URL(`metrics/${name}`, specDir));
  const problem = metricProblem(name, metric, parts);
  if (problem !== undefined) return { problem: `metrics/${name}: ${problem}` };
  const newest = newestVersion(files, metric.id);
  if (newest > Number(metric.version)) {
    return {
      problem: `metrics/${name}: version ${metric.version} is older than ${metric.id}.v${newest}.json`,
    };
  }
  const file = `${metric.id}.v${metric.version}.json`;
  const template = assembleTemplate(parts, metric);
  if (!files.includes(file)) {
    if (check) return { problem: `${file} is missing: run pnpm --filter @trialkit/judge generate` };
    return { file, template };
  }
  if (isDeepStrictEqual(readJson(new URL(file, specDir)), template)) return {};
  return {
    problem: `${file} differs from the assembly of parts.yaml and metrics/${name}. A released file never changes: give metrics/${name} a new version`,
  };
}

/** The value of a YAML file: YAML 1.2 core schema, and a duplicate key is an error. */
function readYaml(url) {
  try {
    return parse(readFileSync(url, 'utf8'));
  } catch (cause) {
    throw new Error(`cannot read ${fileURLToPath(url)} as YAML: ${cause.message}`, { cause });
  }
}

function readJson(url) {
  try {
    return JSON.parse(readFileSync(url, 'utf8'));
  } catch (cause) {
    throw new Error(`cannot read ${fileURLToPath(url)} as JSON`, { cause });
  }
}

/** The highest whole-number version of the files `<id>.v<n>.json`, or 0. */
function newestVersion(files, id) {
  const prefix = `${id}.v`;
  const versions = files
    .filter((file) => file.startsWith(prefix) && file.endsWith('.json'))
    .map((file) => file.slice(prefix.length, -'.json'.length))
    .filter((version) => VERSION.test(version));
  return Math.max(0, ...versions.map(Number));
}

const show = (value) => JSON.stringify(value) ?? String(value);

/** The first problem of the metric definition in the file `name` of metrics/, or undefined. */
function metricProblem(name, metric, parts) {
  if (typeof metric !== 'object' || metric === null || Array.isArray(metric)) {
    return 'must be a YAML mapping';
  }
  const unknown = Object.keys(metric).find((key) => !METRIC_KEYS.includes(key));
  if (unknown !== undefined) return `unknown field ${show(unknown)}`;
  const { id, version, description, definition } = metric;
  if (`${id}.yaml` !== name || !ID.test(id)) {
    return `"id" must be the file name without .yaml, got ${show(id)}`;
  }
  if (typeof version !== 'string' || !VERSION.test(version)) {
    return `"version" must be a whole number above 0, as a string, got ${show(version)}`;
  }
  const blank = Object.entries({ description, definition }).find(
    ([, value]) => typeof value !== 'string' || value.trim() === '',
  );
  if (blank !== undefined) return `"${blank[0]}" must be a nonblank string, got ${show(blank[1])}`;
  return judgeProblem(metric, parts);
}

/** The first problem of the fields that make the judge: output, evidence, rubric and choices. */
function judgeProblem({ output, evidence, rubric, choices }, parts) {
  if (typeof output !== 'string' || !Object.hasOwn(parts.outputs, output)) {
    return `"output" must be "verdict" or "choice", got ${show(output)}`;
  }
  const fields = Object.keys(parts.evidence);
  if (!isFieldList(evidence, fields)) {
    return `"evidence" must name distinct fields of parts.yaml (${fields.join(', ')}), got ${show(evidence)}`;
  }
  if (rubric !== 'optional' && rubric !== 'required') {
    return `"rubric" must be "optional" or "required", got ${show(rubric)}`;
  }
  const choiceMetric = output === 'choice';
  if (choiceMetric !== (choices !== undefined) || (choiceMetric && !isScoreMap(choices))) {
    return `"choices" must map each label to a score from 0 to 1, in a choice metric only, got ${show(choices)}`;
  }
  return undefined;
}

function isFieldList(evidence, fields) {
  return (
    Array.isArray(evidence) &&
    evidence.length > 0 &&
    new Set(evidence).size === evidence.length &&
    evidence.every((field) => fields.includes(field))
  );
}

/** An object of at least one label, each with a score from 0 to 1. */
function isScoreMap(choices) {
  if (typeof choices !== 'object' || choices === null || Array.isArray(choices)) return false;
  const scores = Object.values(choices);
  return (
    scores.length > 0 &&
    scores.every((score) => typeof score === 'number' && score >= 0 && score <= 1)
  );
}
