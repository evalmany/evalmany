import { misuse } from './brands.js';
import { isObject } from './json.js';
import { describeValue } from './text.js';
import type { TokenUsage, TrialResult, UsageInput } from './types.js';

type TotalUsage = TokenUsage & { inputTokens: number; outputTokens: number };

const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'reasoningTokens',
  'inputTokenDetails',
  'outputTokenDetails',
  'cost',
  'totalTokens',
  'raw',
];

const DETAIL_FIELDS = ['inputTokenDetails', 'outputTokenDetails'] as const;

/** Adds independently reported model calls without treating an unknown cost as zero. */
export class UsageCounter {
  readonly #total: TotalUsage = { inputTokens: 0, outputTokens: 0 };
  #missingCost = false;
  #missingCached = false;
  #missingReasoning = false;
  recorded = false;

  add(value: UsageInput | undefined, optional = true): void {
    if (value === undefined && optional) {
      this.#missingCost = true;
      this.#missingCached = true;
      this.#missingReasoning = true;
      return;
    }
    requireUsageObject(value);
    const inputTokens = value.inputTokens ?? 0;
    const outputTokens = value.outputTokens ?? 0;
    const cost = value.cost ?? undefined;
    const cachedInputTokens =
      value.cachedInputTokens ?? value.inputTokenDetails?.cacheReadTokens ?? undefined;
    const reasoningTokens =
      value.reasoningTokens ?? value.outputTokenDetails?.reasoningTokens ?? undefined;
    checkUsage(inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost);
    if (
      value.inputTokens == null &&
      value.outputTokens == null &&
      cachedInputTokens === undefined &&
      reasoningTokens === undefined &&
      cost === undefined
    )
      return;
    const input = finiteSum('inputTokens', this.#total.inputTokens, Math.round(inputTokens));
    const output = finiteSum('outputTokens', this.#total.outputTokens, Math.round(outputTokens));
    finiteSum('totalTokens', input, output);
    const cached =
      cachedInputTokens === undefined
        ? undefined
        : finiteSum(
            'cachedInputTokens',
            this.#total.cachedInputTokens ?? 0,
            Math.round(cachedInputTokens),
          );
    const reasoning =
      reasoningTokens === undefined
        ? undefined
        : finiteSum(
            'reasoningTokens',
            this.#total.reasoningTokens ?? 0,
            Math.round(reasoningTokens),
          );
    const totalCost =
      cost === undefined ? undefined : finiteSum('cost', this.#total.cost ?? 0, cost);
    this.recorded = true;
    this.#total.inputTokens = input;
    this.#total.outputTokens = output;
    this.#addDetails(cached, reasoning, totalCost);
  }

  /** Accumulates optional values without treating missing details as zero. */
  #addDetails(
    cachedInputTokens: number | undefined,
    reasoningTokens: number | undefined,
    cost: number | undefined,
  ): void {
    if (cachedInputTokens === undefined) this.#missingCached = true;
    else this.#total.cachedInputTokens = cachedInputTokens;
    if (reasoningTokens === undefined) this.#missingReasoning = true;
    else this.#total.reasoningTokens = reasoningTokens;
    if (cost === undefined) this.#missingCost = true;
    else this.#total.cost = cost;
  }

  /** Input and output tokens already rounded by each add, without allocating a snapshot. */
  get totalTokens(): number {
    return this.#total.inputTokens + this.#total.outputTokens;
  }

  snapshot(): TotalUsage {
    const result = { ...this.#total };
    if (this.#missingCost) delete result.cost;
    if (this.#missingCached) delete result.cachedInputTokens;
    if (this.#missingReasoning) delete result.reasoningTokens;
    return result;
  }

  get visible(): boolean {
    const usage = this.#total;
    return (
      usage.inputTokens > 0 ||
      usage.outputTokens > 0 ||
      usage.cachedInputTokens !== undefined ||
      usage.reasoningTokens !== undefined ||
      usage.cost !== undefined
    );
  }
}

/** The usage of a trial or a run: all of it, and apart the usage of the task and of the scorers. */
export class UsageTotals {
  readonly all = new UsageCounter();
  readonly task = new UsageCounter();
  readonly scorers = new UsageCounter();

  /** Adds what the task reported (`ctx.addUsage`). */
  addTask(value: UsageInput): void {
    this.all.add(value, false);
    this.task.add(value, false);
  }

  /** Adds what a scorer reported (`ctx.addUsage` of the scorer context). */
  addScorer(value: UsageInput): void {
    this.all.add(value, false);
    this.scorers.add(value, false);
  }

  /** Adds the usage of a trial to the usage of its run. */
  addTrial(usage: TokenUsage | undefined, by: TrialResult['usageBy']): void {
    this.all.add(usage);
    this.task.add(by === undefined ? usage : by.task);
    if (by?.scorers !== undefined) this.scorers.add(by.scorers);
  }

  /** The parts as `usageBy` records them: absent until a scorer reported usage. */
  by(): TrialResult['usageBy'] {
    if (!this.scorers.recorded) return undefined;
    return {
      ...(this.task.recorded && { task: this.task.snapshot() }),
      scorers: this.scorers.snapshot(),
    };
  }
}

function requireUsageObject(value: unknown): asserts value is UsageInput {
  if (!isObject(value)) {
    throw misuse(new TypeError(`addUsage: usage must be an object, got ${describeValue(value)}`));
  }
  const keys = Object.keys(value);
  if (keys.length > 0 && !USAGE_FIELDS.some((field) => field in value)) {
    throw misuse(
      new TypeError(`addUsage: usage has no recognized fields, got ${describeValue(value)}`),
    );
  }
  for (const name of DETAIL_FIELDS) {
    const detail: unknown = (value as Record<string, unknown>)[name];
    if (detail != null && !isObject(detail)) {
      throw misuse(
        new TypeError(`addUsage: ${name} must be an object, got ${describeValue(detail)}`),
      );
    }
  }
}

/** Validates every supported field before mutating any counter. */
function checkUsage(
  input: unknown,
  output: unknown,
  cached: unknown,
  reasoning: unknown,
  cost: unknown,
): void {
  const valid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!(valid(input) && valid(output) && Number.isFinite(input + output))) {
    throw misuse(
      new RangeError(
        `addUsage: token counts must be finite and >= 0, got ${describeValue(input)}, ${describeValue(output)}`,
      ),
    );
  }
  for (const [name, value] of [
    ['cachedInputTokens', cached],
    ['reasoningTokens', reasoning],
    ['cost', cost],
  ] as const) {
    if (value !== undefined && !valid(value))
      throw misuse(
        new RangeError(`addUsage: ${name} must be finite and >= 0, got ${describeValue(value)}`),
      );
  }
}

function finiteSum(name: string, current: number, added: number): number {
  const sum = current + added;
  if (!Number.isFinite(sum)) {
    throw misuse(
      new RangeError(
        `addUsage: cumulative ${name} must be finite, got ${describeValue(sum)}; report smaller usage values`,
      ),
    );
  }
  return sum;
}
