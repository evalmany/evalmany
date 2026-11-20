import { type FileHandle, open, unlink } from 'node:fs/promises';
import { errorMessage } from '@trialkit/core/util';

/** Creates a draft exclusively and removes it when its write fails. */
export async function createWith(path: string, text: string, who: string): Promise<void> {
  const file = await createNew(path, who);
  try {
    await file.writeFile(text, 'utf8');
    await file.close();
  } catch (error) {
    await file.close().catch(() => undefined);
    await deleteDraft(path, error, who);
    throw error;
  }
}

async function deleteDraft(path: string, writeError: unknown, who: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(
      `${who}: the write failed (${errorMessage(writeError)}), and the partial draft ${path} could not be deleted (${errorMessage(error)}); delete it by hand`,
      { cause: writeError },
    );
  }
}

async function createNew(path: string, who: string): Promise<FileHandle> {
  try {
    return await open(path, 'wx');
  } catch (error) {
    const { code, name } = error as NodeJS.ErrnoException;
    if (code !== 'EEXIST' && name !== 'AlreadyExists') throw error;
    throw new Error(
      `${who}: ${path} already exists; write to a new path, or delete the file first`,
      { cause: error },
    );
  }
}
