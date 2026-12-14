import { describeValue, misuseError } from '@trialkit/core/util';
import { attackCategories } from './attack-categories.js';

/**
 * The category that a `vulnerability` names, as the model sees it: its tag and the line of the
 * red-team catalog for it. Any other value is misuse, and the message lists the tags.
 */
export function attackCategory(
  who: string,
  vulnerability: unknown,
): { description: string; tag: string } {
  const description =
    typeof vulnerability === 'string' ? attackCategories.get(vulnerability) : undefined;
  if (typeof vulnerability !== 'string' || description === undefined) {
    const tags = [...attackCategories.keys()].join(', ');
    throw misuseError(
      `${who}: vulnerability must be a tag of the red-team catalog (${tags}), got ${describeValue(vulnerability)}`,
    );
  }
  return { description, tag: vulnerability };
}
