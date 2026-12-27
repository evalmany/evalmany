import { requirePlainFunction, requireText } from '@evalmany/core/internal';
import { describeValue } from '@evalmany/core/util';

/** What each scorer of this package reads from its options: its name and where its answer is. */
export interface AnswerOptions<O> {
  name?: string | undefined;
  output?: ((output: O) => string) | undefined;
}

/**
 * The checked name of a scorer, and the function that picks the answer, when there is one. `fn`
 * names the call in a message. `undefined` and `null` are not given.
 */
export function readAnswerOptions<O>(
  fn: string,
  { name, output }: AnswerOptions<O>,
  fallback: string,
): { name: string; pick: ((output: O) => string) | undefined } {
  const checked = name ?? fallback;
  requireText(`${fn}: name`, checked);
  if (output != null) {
    requirePlainFunction(`${fn}: output`, output, 'pick the answer with a synchronous function');
  }
  return { name: checked, pick: output ?? undefined };
}

/** The answer of a trial: the output, or what `pick` takes from it. It must be a string. */
export function answerOf<O>(
  name: string,
  output: O,
  pick: ((output: O) => unknown) | undefined,
): string {
  const answer = pick === undefined ? output : pick(output);
  if (typeof answer !== 'string') {
    throw new TypeError(`${name}: output must be a string, got ${describeValue(answer)}`);
  }
  return answer;
}
