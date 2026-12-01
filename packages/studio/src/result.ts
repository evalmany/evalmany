import { canonicalJson, isPlainObject } from '@trialkit/core/util';
import type { JsonObject, LoadValue, RunValue } from './protocol.js';
import { inputHashesValue } from './protocol.js';

function invalid(action: string): never {
  throw new TypeError(`invalid child ${action} result`);
}

function hasOnly(value: JsonObject, fields: readonly string[]): boolean {
  return Object.keys(value).every((key) => fields.includes(key));
}

function rows(value: unknown, action: string): JsonObject[] {
  if (!Array.isArray(value)) return invalid(action);
  const result: JsonObject[] = [];
  for (const row of value) {
    if (!isPlainObject(row)) return invalid(action);
    result.push(row);
  }
  return result;
}

function policyValue(value: unknown): LoadValue['policy'] {
  if (value === null) return null;
  if (
    !(isPlainObject(value) && hasOnly(value, ['trials', 'verdict', 'earlyStop', 'errorRetries']))
  ) {
    return invalid('load');
  }
  const { trials, verdict, earlyStop, errorRetries } = value;
  const count = (item: unknown, minimum: number) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= minimum;
  const validVerdict =
    verdict === 'all' ||
    verdict === 'majority' ||
    (isPlainObject(verdict) && hasOnly(verdict, ['atLeast']) && count(verdict['atLeast'], 1));
  if (
    typeof trials !== 'number' ||
    !count(trials, 1) ||
    typeof errorRetries !== 'number' ||
    !count(errorRetries, 0) ||
    typeof earlyStop !== 'boolean' ||
    !validVerdict
  )
    return invalid('load');
  return { trials, verdict, earlyStop, errorRetries };
}

/** Checks a load result against the language-neutral protocol before rendering it. */
export function loadValue(value: unknown): LoadValue {
  if (
    !(
      isPlainObject(value) &&
      hasOnly(value, [
        'evalName',
        'config',
        'labels',
        'cases',
        'casesEditable',
        'casesFromRun',
        'policy',
        'scorers',
      ])
    )
  )
    return invalid('load');
  const { evalName, config, labels, casesEditable, casesFromRun, scorers } = value;
  if (
    typeof evalName !== 'string' ||
    !isPlainObject(config) ||
    (labels !== undefined &&
      (!isPlainObject(labels) ||
        Object.values(labels).some((label) => typeof label !== 'string'))) ||
    typeof casesEditable !== 'boolean' ||
    (casesFromRun !== undefined && typeof casesFromRun !== 'boolean') ||
    !Array.isArray(scorers)
  )
    return invalid('load');
  const checkedScorers: LoadValue['scorers'] = [];
  for (const scorer of scorers) {
    if (
      !(isPlainObject(scorer) && hasOnly(scorer, ['name', 'version'])) ||
      typeof scorer['name'] !== 'string' ||
      typeof scorer['version'] !== 'string'
    )
      return invalid('load');
    checkedScorers.push({ name: scorer['name'], version: scorer['version'] });
  }
  const cases = rows(value['cases'], 'load');
  try {
    canonicalJson(config);
    canonicalJson(cases);
  } catch {
    return invalid('load');
  }
  return {
    evalName,
    config,
    ...(labels !== undefined && { labels: labels as Record<string, string> }),
    cases,
    casesEditable,
    ...(casesFromRun !== undefined && { casesFromRun }),
    policy: policyValue(value['policy']),
    scorers: checkedScorers,
  };
}

/** Checks a run result before using its file or run id. */
export function runValue(value: unknown): RunValue {
  if (!(isPlainObject(value) && hasOnly(value, ['runId', 'file', 'cases', 'inputHashes'])))
    return invalid('run');
  const { runId, file, cases, inputHashes } = value;
  if (typeof runId !== 'string' || runId === '' || typeof file !== 'string' || file === '') {
    return invalid('run');
  }
  try {
    return {
      runId,
      file,
      ...(cases !== undefined && { cases: rows(cases, 'run') }),
      ...(inputHashes !== undefined && { inputHashes: inputHashesValue(inputHashes) }),
    };
  } catch {
    return invalid('run');
  }
}

/** A save has exactly one successful result. */
export function savedValue(value: unknown): { saved: true } {
  if (!(isPlainObject(value) && hasOnly(value, ['saved'])) || value['saved'] !== true) {
    return invalid('save');
  }
  return { saved: true };
}
