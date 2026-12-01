import type { CassetteResponse } from './cassette.js';
import { stringifyJson } from './json.js';

const JSON_HEADERS = { 'content-type': 'application/json' };
const encoder = new TextEncoder();

/** Makes the HTTP response that one cassette response describes. */
export function responseFrom(response: CassetteResponse): Response {
  if ('chunks' in response) {
    let position = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = response.chunks[position];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        position += 1;
        controller.enqueue(encoder.encode(chunk));
      },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }
  return new Response(stringifyJson(response.body), {
    status: response.status,
    headers: JSON_HEADERS,
  });
}
