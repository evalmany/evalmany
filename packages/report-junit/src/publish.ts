import { randomUUID } from 'node:crypto';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorMessage } from '@trialkit/core/util';

/** Publish only closed, complete XML, without replacing another writer's result. */
export async function publishXml(target: string, xml: string): Promise<void> {
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const draft = join(parent, `.trialkit-junit-${randomUUID()}.tmp`);
  const file = await open(draft, 'wx');
  let failure: { error: unknown } | undefined;
  try {
    await file.writeFile(xml, 'utf8');
  } catch (error) {
    failure = { error };
  }
  try {
    await file.close();
  } catch (error) {
    failure ??= { error };
  }
  if (failure === undefined) {
    try {
      await link(draft, target);
    } catch (error) {
      const exists =
        typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
      failure = {
        error: exists
          ? new Error(
              `junitFile: ${target} already exists; delete it, or use { dir } for one file per run`,
              { cause: error },
            )
          : error,
      };
    }
  }
  try {
    await unlink(draft);
  } catch (cleanup) {
    throw new Error(
      `junitFile: could not remove draft ${draft}; remove it before retry: ${errorMessage(cleanup)}`,
      { cause: failure === undefined ? cleanup : failure.error },
    );
  }
  if (failure !== undefined) throw failure.error;
}
