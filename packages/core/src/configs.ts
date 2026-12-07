import { misuse } from './brands.js';
import { describeValue } from './text.js';
import { labelMapKey, snapshotLabels } from './validate.js';

type Labels = Readonly<Record<string, string>>;

// Mixed label maps infer optional keys. A required key still needs a string.
type LabelValues<T> = Partial<Labels> & (Labels | { [K in keyof T]: string });

/** Calls run once per config with its captured labels, after checking every config's labels. */
export function forConfigs<C extends { readonly labels: LabelValues<C['labels']> }, T>(
  configs: readonly C[],
  run: (config: C, options: { labels: Labels }) => T,
): T[] {
  if (!Array.isArray(configs) || configs.length === 0) {
    throw misuse(new TypeError(`configs must be a nonempty array, got ${describeValue(configs)}`));
  }
  const seen = new Map<string, number>();
  const entries = Array.from(configs, (config: C, index) => {
    const source = config?.labels;
    const path = `configs[${index}].labels`;
    const labels = snapshotLabels(source, path);
    if (labels === undefined) {
      throw misuse(
        new TypeError(`${path} must be an object of strings, got ${describeValue(source)}`),
      );
    }
    const key = labelMapKey(labels);
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw misuse(
        new TypeError(
          `configs[${previous}] and configs[${index}] have the same labels; give each config distinct labels`,
        ),
      );
    }
    seen.set(key, index);
    return { config, labels };
  });
  return entries.map(({ config, labels }) => run(config, { labels }));
}
