const MAX_DIMENSIONS = 8_192;
const MAX_COORDINATES = 262_144;

function readCoordinates(vector: unknown[], width: number, copy: boolean): number[] | string {
  const coordinates = copy ? new Array<number>(width) : (vector as number[]);
  let index = 0;
  for (const value of vector) {
    if (index === width) return 'inconsistent vector dimensions';
    if (typeof value !== 'number' || !Number.isFinite(value))
      return 'vectors must contain finite numbers';
    if (copy) coordinates[index] = value;
    index++;
  }
  return index === width ? coordinates : 'inconsistent vector dimensions';
}

function vectorWidth(
  vector: unknown,
  dimensions: number | undefined,
  count: number,
): number | string {
  const width = Array.isArray(vector) ? vector.length : 0;
  if (
    !Number.isInteger(width) ||
    width < 1 ||
    width > MAX_DIMENSIONS ||
    width !== (dimensions ?? width)
  )
    return 'vectors must have equal dimensions from 1 to 8,192';
  return width * count > MAX_COORDINATES ? 'vectors exceed 262,144 coordinates' : width;
}

/** Validate a batch, optionally snapshotting an app-owned reply. */
export function readEmbeddingVectors(
  raw: unknown,
  count: number,
  copy = false,
): number[][] | string {
  if (!Array.isArray(raw) || raw.length !== count) return `expected vector count ${count}`;
  const vectors = copy ? new Array<number[]>(count) : (raw as number[][]);
  let dimensions: number | undefined;
  let index = 0;
  for (const vector of raw as unknown[]) {
    if (index === count) return `expected vector count ${count}`;
    const width = vectorWidth(vector, dimensions, count);
    if (typeof width === 'string') return width;
    dimensions = width;
    const coordinates = readCoordinates(vector as unknown[], width, copy);
    if (typeof coordinates === 'string') return coordinates;
    if (copy) vectors[index] = coordinates;
    index++;
  }
  return index === count ? vectors : `expected vector count ${count}`;
}
