import { misuse } from './brands.js';
import { throwUnreadableUsage } from './errors.js';
import { isObject } from './json.js';
import { describeValue } from './text.js';
import type { TokenUsage, TrialResult, UsageInput } from './types.js';

type TotalUsage = TokenUsage & { inputTokens: number; outputTokens: number };
type UsageUpdate = readonly [
  number,
  number,
  number | undefined,
  number | undefined,
  number | undefined,
];
type ReportedCounts = [
  input: number | undefined,
  output: number | undefined,
  cached: number | undefined,
  reasoning: number | undefined,
  cost: number | undefined,
];

/** Owned trial contributions: unknown details never carry a partial subtotal into the run. */
export interface TrialUsage {
  readonly total: UsageUpdate;
  readonly task: UsageUpdate | undefined;
  readonly scorers: UsageUpdate | undefined;
  readonly visible: boolean;
}

export function tokenUsage([
  inputTokens,
  outputTokens,
  cached,
  reasoning,
  cost,
]: UsageUpdate): TotalUsage {
  return {
    inputTokens,
    outputTokens,
    ...(cached !== undefined && { cachedInputTokens: cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
    ...(cost !== undefined && { cost }),
  };
}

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

/** Adds independently reported model calls without treating an unknown cost as zero. */
export class UsageCounter {
  readonly #total: TotalUsage = { inputTokens: 0, outputTokens: 0 };
  #missingCost = false;
  #missingCached = false;
  #missingReasoning = false;
  recorded = false;

  /** Stages a contribution without changing totals or missing-field flags. */
  prepare(value: UsageUpdate | undefined): UsageUpdate | undefined {
    if (value === undefined) return;
    const [inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost] = value;
    const input = finiteSum('inputTokens', this.#total.inputTokens, inputTokens);
    const output = finiteSum('outputTokens', this.#total.outputTokens, outputTokens);
    finiteSum('totalTokens', input, output);
    const cached =
      cachedInputTokens === undefined
        ? undefined
        : finiteSum('cachedInputTokens', this.#total.cachedInputTokens ?? 0, cachedInputTokens);
    const reasoning =
      reasoningTokens === undefined
        ? undefined
        : finiteSum('reasoningTokens', this.#total.reasoningTokens ?? 0, reasoningTokens);
    const totalCost =
      cost === undefined ? undefined : finiteSum('cost', this.#total.cost ?? 0, cost);
    return [input, output, cached, reasoning, totalCost];
  }

  commit(update: UsageUpdate | undefined): void {
    if (update === undefined) return;
    const [input, output, cached, reasoning, totalCost] = update;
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

  contribution(): UsageUpdate | undefined {
    if (!this.recorded) return;
    const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost } = this.#total;
    return [
      inputTokens,
      outputTokens,
      this.#missingCached ? undefined : cachedInputTokens,
      this.#missingReasoning ? undefined : reasoningTokens,
      this.#missingCost ? undefined : cost,
    ];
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
    const contribution = normalizeUsage(value, false);
    const all = this.all.prepare(contribution);
    const task = this.task.prepare(contribution);
    this.all.commit(all);
    this.task.commit(task);
  }

  /** Adds what a scorer reported (`ctx.addUsage` of the scorer context). */
  addScorer(value: UsageInput): void {
    const contribution = normalizeUsage(value, false);
    const all = this.all.prepare(contribution);
    const scorers = this.scorers.prepare(contribution);
    this.all.commit(all);
    this.scorers.commit(scorers);
  }

  /** Captures the trial's contribution even when it has no public usage field. */
  trial(): TrialUsage | undefined {
    const total = this.all.contribution();
    if (total === undefined) return;
    const scorers = this.scorers.contribution();
    const task = scorers === undefined ? total : this.task.contribution();
    return { total, task, scorers, visible: this.all.visible };
  }

  /** Adds a trial's already normalized terms to the run. */
  addTrial(usage: TrialUsage): void {
    const all = this.all.prepare(usage.total);
    const task = this.task.prepare(usage.task);
    const scorers = this.scorers.prepare(usage.scorers);
    this.all.commit(all);
    this.task.commit(task);
    this.scorers.commit(scorers);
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
}

/** Reads user fields once before presence, validation, rounding and atomic staging. */
function normalizeUsage(value: unknown, optional = true): UsageUpdate | undefined {
  try {
    return readUsage(value, optional, roundedUsage);
  } catch (error) {
    throwUnreadableUsage(error, value);
  }
}

/** Checked flat port usage, without ledger rounding or default counts. */
export function projectUsage(value: unknown): TokenUsage | undefined {
  return readUsage(value, true, usageSnapshot);
}

const usageSnapshot: (...counts: ReportedCounts) => TokenUsage = (
  input,
  output,
  cached,
  reasoning,
  cost,
) => {
  const result: TokenUsage = {};
  if (input !== undefined) result.inputTokens = input;
  if (output !== undefined) result.outputTokens = output;
  if (cached !== undefined) result.cachedInputTokens = cached;
  if (reasoning !== undefined) result.reasoningTokens = reasoning;
  if (cost !== undefined) result.cost = cost;
  return result;
};

const roundedUsage: (...counts: ReportedCounts) => UsageUpdate = (
  input,
  output,
  cached,
  reasoning,
  cost,
) => [
  Math.round(input ?? 0),
  Math.round(output ?? 0),
  cached === undefined ? undefined : Math.round(cached),
  reasoning === undefined ? undefined : Math.round(reasoning),
  cost,
];

function readUsage<T>(
  value: unknown,
  optional: boolean,
  project: (...counts: ReportedCounts) => T,
): T | undefined {
  if (value === undefined && optional) return;
  requireUsageObject(value);
  const {
    inputTokens: rawInput,
    outputTokens: rawOutput,
    cachedInputTokens: rawCached,
    reasoningTokens: rawReasoning,
    inputTokenDetails,
    outputTokenDetails,
    cost: rawCost,
  } = value;
  requireUsageDetail('inputTokenDetails', inputTokenDetails);
  requireUsageDetail('outputTokenDetails', outputTokenDetails);
  const input = rawInput ?? undefined;
  const output = rawOutput ?? undefined;
  const cached = rawCached ?? inputTokenDetails?.cacheReadTokens ?? undefined;
  const reasoning = rawReasoning ?? outputTokenDetails?.reasoningTokens ?? undefined;
  const cost = rawCost ?? undefined;
  checkUsage(input ?? 0, output ?? 0, cached, reasoning, cost);
  if (
    input === undefined &&
    output === undefined &&
    cached === undefined &&
    reasoning === undefined &&
    cost === undefined
  )
    return;
  return project(input, output, cached, reasoning, cost);
}

function requireUsageDetail(name: string, detail: unknown): void {
  if (detail != null && !isObject(detail)) {
    throw misuse(
      new TypeError(`addUsage: ${name} must be an object, got ${describeValue(detail)}`),
    );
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
