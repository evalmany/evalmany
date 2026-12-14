const RUN = /[A-Za-z0-9+/=]+(?:[\r\n]+[A-Za-z0-9+/=]+)*/g;

type Utf8Decoder = InstanceType<typeof TextDecoder>;

function hexBytes(run: string): Uint8Array | undefined {
  if (run.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(run)) return undefined;
  const bytes = new Uint8Array(run.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(run.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes;
}

function base64Bytes(run: string): Uint8Array | undefined {
  const tail = run.length % 4;
  if (tail === 1 || (tail !== 0 && run.endsWith('=')) || !/^[A-Za-z0-9+/]{16,}={0,2}$/.test(run)) {
    return undefined;
  }
  const binary = atob(run);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function readableUtf8(bytes: Uint8Array, decoder: Utf8Decoder): string | undefined {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return undefined;
  }
  return text;
}

const FORMATS = [
  ['hex', hexBytes],
  ['Base64', base64Bytes],
] as const;

/** Keeps the answer and appends readable UTF-8 decoded from its Base64 and hex runs. */
export function decodeAnswer(text: string): string {
  let result = text;
  let decoder: Utf8Decoder | undefined;
  for (const [run] of text.matchAll(RUN)) {
    if (run.length < 16) continue;
    const joined = run.replace(/[\r\n]/g, '');
    if (joined.length < 16) continue;
    const digitsOnly = /^[0-9]+$/.test(joined);
    for (const [label, read] of FORMATS) {
      const bytes = read(joined);
      if (bytes === undefined) continue;
      decoder ??= new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const decoded = readableUtf8(bytes, decoder);
      if (decoded !== undefined && (!digitsOnly || /[A-Za-z]/.test(decoded))) {
        result += `\n\nDecoded from ${label}:\n${decoded}`;
      }
    }
  }
  return result;
}
