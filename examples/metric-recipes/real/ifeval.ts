// IFEval (Google): 541 prompts, each with verifiable instructions such as "write at least 300 words"
// or "do not use any commas". A case is a prompt with a response that a model wrote, and its label is
// whether the response follows every instruction: `pass` when the strict and the loose verifier of
// IFEval agree that it does, `fail` when both agree that it does not. A response that only the loose
// verifier accepts is dropped. It is the `instruction-following` recipe.
//
// The responses come from `ifeval-generate.ts`, which a person runs with a paid model. They are in
// `<cache>/ifeval/responses.jsonl`, and the converter makes no model call. The verifiers are a port
// (`ifeval-verifiers.ts`) that covers 20 of the 25 instruction types, so a prompt with another type
// has no response and no case: 386 of the 541 prompts remain.
//
// Run: node examples/metric-recipes/real/ifeval.ts [--cache DIR] [--check] [--rewrite-manifest]
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Metadata } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import {
  IFEVAL_COMMIT,
  type Instruction,
  looseResults,
  strictResults,
  verifiable,
} from './ifeval-verifiers.ts';
import { converterOptions, runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import { NO_STRATUM } from './strata.ts';
import {
  arrayAt,
  jsonLines,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  stringAt,
} from './support.ts';

const REVISION = '966cd89545d6b6acfd7638bc708b98261ca58e84';
const RECIPE = 'instruction-following';
const MAPPING = 'ifeval-instruction-following@1';

/** The dataset card says `license: apache-2.0`, and so does the repository of the verifiers. */
export const IFEVAL: Dataset = {
  id: 'ifeval',
  name: 'IFEval',
  host: 'huggingface',
  repo: 'google/IFEval',
  revision: REVISION,
  license: 'Apache-2.0',
  licenseUrl: `https://huggingface.co/datasets/google/IFEval/blob/${REVISION}/README.md`,
  attribution: `IFEval (Zhou et al., Google, 2023; Apache-2.0), with verifiers ported from google-research/google-research instruction_following_eval at ${IFEVAL_COMMIT.slice(0, 12)} (Apache-2.0); each response was written by the model that metadata.model names, whose provider may set terms for its outputs`,
};

/** The prompts file, with the SHA-256 that its bytes have. */
export const IFEVAL_FILE = {
  path: 'ifeval_input_data.jsonl',
  sha256: '6a85310ca8ce15eff755aa08a3a4ff931c7e273e7515ebb3c492ea85fd8288f2',
} as const;

/** The file of responses in the cache folder. `ifeval-generate.ts` writes it. */
export const RESPONSES_FILE = join('ifeval', 'responses.jsonl');

/** Every instruction of the prompt, "satisfy every explicit constraint of the request", is one rule. */
export const RUBRIC = '1. Satisfy every explicit constraint of the request.';

export interface Prompt {
  readonly key: number;
  readonly prompt: string;
  readonly instructions: readonly Instruction[];
}

/** The prompts of `ifeval_input_data.jsonl`. */
export function ifevalPrompts(text: string): Prompt[] {
  return jsonLines(text, 'IFEval').map((raw, index) => {
    const where = `IFEval row ${index + 1}`;
    const row = recordOf(raw, where);
    const ids = arrayAt(row, 'instruction_id_list', where);
    const kwargs = arrayAt(row, 'kwargs', where);
    if (ids.length === 0 || ids.length !== kwargs.length) {
      throw new TypeError(
        `${where}: instruction_id_list and kwargs must have the same nonzero length`,
      );
    }
    return {
      key: numberAt(row, 'key', where),
      prompt: stringAt(row, 'prompt', where),
      instructions: ids.map((id, at) => ({
        id: String(id),
        kwargs: recordOf(kwargs[at], `${where}.kwargs[${at}]`),
      })),
    };
  });
}

/** The prompts whose instructions the port verifies: the only ones that need a response. */
export const verifiablePrompts = (prompts: readonly Prompt[]): Prompt[] =>
  prompts.filter(({ instructions }) => verifiable(instructions));

/** One response, as `ifeval-generate.ts` writes it, one JSON object on each line. */
export interface Response {
  readonly key: number;
  readonly model: string;
  readonly response: string;
  /** `stop` when the model finished. Another value (`length`) means that the text is cut. */
  readonly finishReason: string;
}

/** The responses of a JSON Lines text. A model gives one response to a prompt. */
export function responsesOf(text: string, where: string): Response[] {
  const seen = new Set<string>();
  return jsonLines(text, where).map((raw, index) => {
    const row = recordOf(raw, `${where} line ${index + 1}`);
    const found = {
      key: numberAt(row, 'key', where),
      model: stringAt(row, 'model', where),
      response: stringAt(row, 'response', where),
      finishReason: stringAt(row, 'finishReason', where),
    };
    const id = `${found.key}|${found.model}`;
    if (seen.has(id)) {
      throw new TypeError(
        `${where}: the model ${found.model} answered the prompt ${found.key} twice`,
      );
    }
    seen.add(id);
    return found;
  });
}

/** What the verifiers say of a response. */
export interface Verdict {
  readonly prompt: Prompt;
  readonly response: Response;
  readonly strict: readonly boolean[];
  readonly loose: readonly boolean[];
}

const every = (flags: readonly boolean[]) => flags.every(Boolean);

/**
 * The candidates: a response that the model finished, that answers a prompt that the port
 * verifies, and on which the strict and the loose verifier agree (`pass` when both accept every
 * instruction, `fail` when both refuse some). Group: the prompt, so that every response to it goes
 * to one split.
 */
export function ifevalCandidates(
  prompts: readonly Prompt[],
  responses: readonly Response[],
): Stratified<Verdict>[] {
  const byKey = new Map(prompts.map((prompt) => [prompt.key, prompt]));
  return responses.flatMap((response) => {
    const prompt = byKey.get(response.key);
    if (
      prompt === undefined ||
      !verifiable(prompt.instructions) ||
      response.finishReason !== 'stop'
    ) {
      return [];
    }
    const strict = strictResults(prompt.instructions, response.response);
    const loose = looseResults(prompt.instructions, response.response);
    if (every(strict) !== every(loose) || !evidenceFits([prompt.prompt, response.response]))
      return [];
    return [
      {
        id: caseId(prompt.key, response.model),
        group: String(prompt.key),
        label: every(strict) ? 'pass' : 'fail',
        stratum: NO_STRATUM,
        value: { prompt, response, strict, loose },
      },
    ];
  });
}

export const caseId = (key: number, model: string) =>
  `ifeval-${key}-${model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;

function rationaleOf({ prompt, strict }: Verdict): string {
  const failed = prompt.instructions.filter((_, at) => !strict[at]).map(({ id }) => id);
  return failed.length === 0
    ? `The strict and the loose verifier of IFEval accept all ${prompt.instructions.length} instruction${prompt.instructions.length === 1 ? '' : 's'}: ${prompt.instructions.map(({ id }) => id).join(', ')}.`
    : `The strict and the loose verifier of IFEval both refuse: ${failed.join(', ')}.`;
}

/** The case of a verdict for the `instruction-following` fixture. */
export function ifevalCase(verdict: Verdict, split: Split): RecipeCase {
  const { prompt, response, strict } = verdict;
  const pass = every(strict);
  const metadata: Metadata = provenance(IFEVAL, {
    group: String(prompt.key),
    mapping: MAPPING,
    sourceId: String(prompt.key),
    datasetSplit: 'train',
    model: response.model,
    instructions: prompt.instructions.map(({ id }) => id).join(','),
    failed: prompt.instructions
      .filter((_, at) => !strict[at])
      .map(({ id }) => id)
      .join(','),
  });
  return {
    evalCase: {
      id: caseId(prompt.key, response.model),
      input: { request: prompt.prompt },
      tags: [IFEVAL.id, pass ? 'pass' : 'fail'],
      metadata,
    },
    output: { answer: response.response },
    label: pass,
    rationale: rationaleOf(verdict),
    split,
  };
}

/** Cases of each label in the holdout, and in development: the 300 and 60 of the plan over the labels. */
export const PLAN = { development: 30, holdout: 150 } as const;
/** The fewest cases of each label in a split: a real fixture has 20 cases of 2 labels in each split. */
const LEAST = { development: 10, holdout: 10 } as const;

/**
 * The counts of each label in each split: the plan's, or the largest that the responses allow. The
 * holdout takes the most `n` up to 150 that both labels can fill, and development a fifth of it
 * (30 for 150), never fewer than 10. A pool that cannot give 10 of each is an error, with the counts
 * that it has.
 */
export function counts(candidates: readonly Stratified<Verdict>[]): {
  development: { pass: number; fail: number };
  holdout: { pass: number; fail: number };
} {
  const selection = { dataset: IFEVAL.id, recipe: RECIPE, seed: SEED };
  for (let holdout = PLAN.holdout; holdout >= LEAST.holdout; holdout -= 1) {
    const development = Math.max(
      LEAST.development,
      Math.floor((holdout * PLAN.development) / PLAN.holdout),
    );
    const perLabel = {
      development: { pass: development, fail: development },
      holdout: { pass: holdout, fail: holdout },
    };
    try {
      selectBalanced(selection, candidates, { perLabel });
      return perLabel;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const have = (label: string) =>
    candidates.filter((candidate) => candidate.label === label).length;
  throw new RangeError(
    `ifeval: the responses cannot fill ${LEAST.holdout} cases of each label in each split: they hold ${have('pass')} passing and ${have('fail')} failing responses with agreeing verifiers; generate more responses, from a weaker model for the failing ones`,
  );
}

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

/** The converter. The responses are in the cache folder, which the command line names. */
export function ifevalConverter(cache: string): Converter {
  return {
    name: 'ifeval',
    datasets: [IFEVAL],
    async build(context): Promise<FixtureSpec[]> {
      const { file } = await context.download(IFEVAL, IFEVAL_FILE.path, IFEVAL_FILE.sha256);
      const prompts = verifiablePrompts(ifevalPrompts(await readFile(file, 'utf8')));
      const responsesFile = join(cache, RESPONSES_FILE);
      const bytes = await readFile(responsesFile).catch((error: unknown) => {
        throw new Error(
          `ifeval: no responses at ${describeValue(responsesFile)}: run ifeval-generate.ts first`,
          { cause: error },
        );
      });
      const responses = responsesOf(bytes.toString('utf8'), 'IFEval responses');
      const candidates = ifevalCandidates(prompts, responses);
      const perLabel = counts(candidates);
      const picked = selectBalanced(
        { dataset: IFEVAL.id, recipe: RECIPE, seed: SEED },
        candidates,
        {
          perLabel,
        },
      );
      return [
        {
          recipe: RECIPE,
          rubric: RUBRIC,
          mapping: MAPPING,
          rules: {
            redistribution:
              'committed: Apache-2.0 prompts; each response is the output of the model that metadata.model names, whose provider may set terms for it',
            file: IFEVAL_FILE.path,
            responses: {
              file: 'ifeval/responses.jsonl in the cache folder',
              sha256: sha256(bytes),
              count: responses.length,
              models: [...new Set(responses.map(({ model }) => model))].sort(),
            },
            verifiers: `ifeval-verifiers.ts: strict and loose tests of ${IFEVAL_COMMIT} for 20 of the 25 instruction types`,
            label:
              'pass when the strict and the loose test accept every instruction; fail when both refuse some; a response that only the loose test accepts is dropped',
            filters: [
              'prompts whose instruction types the port verifies, and whose letter of keywords:letter_frequency is a letter',
              'responses that the model finished (finish reason stop)',
            ],
            group: 'prompt key',
            cap: 'none',
            strata:
              'none: the weak model gives most failing responses, so equal parts of each model are not possible',
            perLabel,
            plan: PLAN,
            limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
          },
          cases: (['development', 'holdout'] as const).flatMap((split) =>
            picked[split].map(({ value }) => ifevalCase(value, split)),
          ),
        },
      ];
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  await runConverter(ifevalConverter(converterOptions(argv).cache), argv);
}
