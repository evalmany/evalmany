const NON_TOKEN = /[^!#$%&'*+.^_`|~0-9A-Za-z-]/;

/** A nonempty HTTP field-name token. */
export function isHeaderToken(name: string): boolean {
  return name.length > 0 && !NON_TOKEN.test(name);
}

/** A Latin-1 byte string usable in a saved stream header. */
export function isHeaderByteString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const byte = value.charCodeAt(i);
    if (byte > 255 || byte === 0 || byte === 10 || byte === 13) return false;
  }
  return true;
}

function trimField(value: string, from: number, to: number): string {
  let start = from;
  let end = to;
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
}

/** Fetch coalesces repeated fields; quoted commas and escaped quotes are not separators. */
function* mediaFields(value: string): Generator<string> {
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let offset = 0; offset < value.length; offset++) {
    const char = value[offset];
    if (escaped) escaped = false;
    else if (quoted && char === '\\') escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) {
      yield trimField(value, start, offset);
      start = offset + 1;
    }
  }
  yield quoted ? '' : trimField(value, start, value.length);
}

/** Return the first Content-Type field only when all fields name a single media type. */
export function responseContentType(value: string): { field: string; media: string } | undefined {
  if (!isHeaderByteString(value)) return undefined;
  let first: { field: string; media: string } | undefined;
  for (const field of mediaFields(value)) {
    const end = field.indexOf(';');
    const media = (end < 0 ? field : field.slice(0, end)).trim().toLowerCase();
    const slash = media.indexOf('/');
    if (
      slash < 1 ||
      !isHeaderToken(media.slice(0, slash)) ||
      !isHeaderToken(media.slice(slash + 1)) ||
      (first !== undefined && media !== first.media)
    ) {
      return undefined;
    }
    first ??= { field, media };
  }
  return first;
}

const STREAM_TYPES = new Set([
  'text/event-stream',
  'application/x-ndjson',
  'application/ndjson',
  'application/json-seq',
]);

/** A declared media type outside the text formats must not put request bytes in the cassette. */
export function binaryRequestType(field: string | null): boolean {
  if (field === null) return false;
  const media = responseContentType(field)?.media;
  return !(
    media !== undefined &&
    (media.startsWith('text/') ||
      media === 'application/json' ||
      media === 'application/xml' ||
      media === 'application/x-www-form-urlencoded' ||
      STREAM_TYPES.has(media) ||
      media.endsWith('+json') ||
      media.endsWith('+xml'))
  );
}

/**
 * How to record a reply to a request of this method and of this `Content-Type`, with the field that
 * a stream cassette keeps, or `undefined` for a reply that is not recordable. A HEAD reply has no
 * body to record.
 */
export function responseKind(
  method: string,
  value: string | null,
): { kind: 'json' | 'stream'; field: string } | undefined {
  const parsed = value === null || method === 'HEAD' ? undefined : responseContentType(value);
  if (parsed === undefined) return undefined;
  const { field, media } = parsed;
  if (STREAM_TYPES.has(media)) return { kind: 'stream', field };
  return media === 'application/json' || media.endsWith('+json')
    ? { kind: 'json', field }
    : undefined;
}
