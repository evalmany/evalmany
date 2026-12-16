// The command line of a converter.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describeValue } from '@trialkit/core/util';
import type { Split } from '../../recipes.ts';
import { convert } from './convert.ts';
import type { AnyCase, Converter, ConvertOptions } from './converter.ts';

/** The options of a converter command: `--cache DIR`, `--check` and `--rewrite-manifest`. */
export function converterOptions(argv: readonly string[]): ConvertOptions {
  let cache = join(homedir(), '.cache', 'trialkit-calibration');
  let check = false;
  let rewriteManifest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (argument === '--check') {
      check = true;
    } else if (argument === '--rewrite-manifest') {
      rewriteManifest = true;
    } else if (argument === '--cache') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--'))
        throw new TypeError('--cache needs a value');
      cache = resolve(value);
      index += 1;
    } else {
      throw new TypeError(`Unknown option ${describeValue(argument)}`);
    }
  }
  if (check && rewriteManifest) {
    throw new TypeError('--check writes nothing, so it cannot rewrite the manifest');
  }
  return { cache, check, rewriteManifest };
}

/** The `main` of a converter: parse the options, convert, and print what was made. */
export async function runConverter<C extends AnyCase>(
  converter: Converter<C>,
  argv: readonly string[],
): Promise<void> {
  const done = await convert(converter, converterOptions(argv));
  for (const { recipe, counts } of done.fixtures) {
    const show = (split: Split) =>
      Object.entries(counts[split])
        .map(([label, count]) => `${count} ${label}`)
        .join(' / ');
    process.stdout.write(
      `${recipe}: development ${show('development')}; holdout ${show('holdout')}\n`,
    );
  }
  const verb = argv.includes('--check') ? 'Checked' : 'Wrote';
  process.stdout.write(
    `${verb} ${done.sample} fixtures in ${done.folder} and the manifest ${done.manifestFile}\n`,
  );
}
