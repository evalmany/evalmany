import { misuse } from './marks.js';
import type { TokenUsage, UsageInput } from './types.js';
import { describeValue } from './util.js';

type TotalUsage = TokenUsage & { inputTokens: number; outputTokens: number };

/** Adds independently reported model calls without treating an unknown cost as zero. */
export class UsageCounter {
  readonly #total: TotalUsage = { inputTokens: 0, outputTokens: 0 };
  #missingCost = false;
  #missingCached = false;
  #missingReasoning = false;
  recorded = false;

  add(value: UsageInput | undefined): void {
    if (value === undefined) {
      this.#missingCost = true;
      this.#missingCached = true;
      this.#missingReasoning = true;
      return;
    }
    const { inputTokens = 0, outputTokens = 0, cost } = value;
    const cachedInputTokens =
      value.cachedInputTokens !== undefined
        ? value.cachedInputTokens
        : value.inputTokenDetails?.cacheReadTokens;
    const reasoningTokens =
      value.reasoningTokens !== undefined
        ? value.reasoningTokens
        : value.outputTokenDetails?.reasoningTokens;
    checkUsage(inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost);
    if (
      value.inputTokens === undefined &&
      value.outputTokens === undefined &&
      cachedInputTokens === undefined &&
      reasoningTokens === undefined &&
      cost === undefined
    )
      return;
    this.recorded = true;
    this.#total.inputTokens += Math.round(inputTokens);
    this.#total.outputTokens += Math.round(outputTokens);
    if (cachedInputTokens === undefined) this.#missingCached = true;
    else
      this.#total.cachedInputTokens =
        (this.#total.cachedInputTokens ?? 0) + Math.round(cachedInputTokens);
    if (reasoningTokens === undefined) this.#missingReasoning = true;
    else
      this.#total.reasoningTokens =
        (this.#total.reasoningTokens ?? 0) + Math.round(reasoningTokens);
    if (cost === undefined) this.#missingCost = true;
    else this.#total.cost = (this.#total.cost ?? 0) + cost;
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
