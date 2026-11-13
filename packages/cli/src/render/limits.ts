// How much of a history the reports show: the caps of each report, and how a long recorded text is
// cut. The package README states the same numbers.

/** The Markdown report and the trace evidence in it, for `$GITHUB_STEP_SUMMARY` or a comment. */
export const MARKDOWN_BYTES = 64 * 1024;
/** The HTML report: one page. A bigger page is replaced by a notice. */
export const HTML_BYTES = 10 * 1024 * 1024;
/** The trace and log fragments of one trial in the HTML report. */
export const TRIAL_BYTES = 256 * 1024;
/** The spans, and the logs, of one trial that the Markdown report lists. */
export const MARKDOWN_TRACE_ROWS = 20;
/** Per series of a report, or per eval of a comparison: the flips that get a table row. */
export const MAX_FLIP_ROWS = 20;
/** A longer recorded text shows its start: behind a click in HTML, with `…` in Markdown. */
const PREVIEW_CHARS = 300;
/** A recorded text in the HTML report: at most this many bytes of escaped HTML. */
const VALUE_BYTES = 4096;
const ESCAPED_BYTES: Record<string, number> = { '&': 5, '<': 4, '>': 4, '"': 6, "'": 5 };

/**
 * A recorded text as the reports show it. `whole`: at most 4 KiB of escaped HTML, and a note on
 * the characters that it leaves out. `preview`: for a text of more than 300 characters, its first
 * 300 and `…`. `omitted`: the characters that `whole` leaves out.
 */
export function clip(text: string): {
  whole: string;
  preview: string | undefined;
  omitted: number;
} {
  const limited = bounded(text, VALUE_BYTES);
  const start = preview(limited.text, PREVIEW_CHARS);
  const note =
    limited.omitted > 0 ? ` (${limited.omitted} characters omitted; see source JSONL)` : '';
  return {
    whole: `${limited.text}${note}`,
    preview: start.clipped ? `${start.text}…` : undefined,
    omitted: limited.omitted,
  };
}

/** The text, or the preview of a text of more than 300 characters (see `clip`). */
export function shortText(text: string): string {
  return clip(text).preview ?? text;
}

/** The first `limit` characters of the text, and whether it has more. */
function preview(text: string, limit: number): { text: string; clipped: boolean } {
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === limit) return { text: text.slice(0, end), clipped: true };
    end += char.length;
    count++;
  }
  return { text, clipped: false };
}

/** Limit escaped value bytes, so markup expansion cannot evade the value limit. */
export function bounded(text: string, maxBytes: number): { text: string; omitted: number } {
  let used = 0;
  let end = 0;
  let omitted = 0;
  let clipped = false;
  for (const char of text) {
    if (clipped) {
      omitted++;
      continue;
    }
    const size = ESCAPED_BYTES[char] ?? utf8Size(char);
    if (used + size > maxBytes) {
      omitted++;
      clipped = true;
      continue;
    }
    used += size;
    end += char.length;
  }
  return { text: text.slice(0, end), omitted };
}

function utf8Size(char: string): number {
  const point = char.codePointAt(0) ?? 0;
  if (point <= 0x7f) return 1;
  if (point <= 0x7ff) return 2;
  return point <= 0xffff ? 3 : 4;
}
