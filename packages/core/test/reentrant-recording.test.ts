import { describe, expect, it } from 'vitest';
import { LOG_ATTACHMENT, MAX_LOG_BYTES } from '../src/logs.js';
import { type TestTrialContext, trialContext } from '../src/testing.js';

/** The `sequence` and `message` of each log that a context recorded, in order. */
function logsOf(ctx: TestTrialContext): [number, string][] {
  return ctx.attachments
    .filter((attachment) => attachment.name === LOG_ATTACHMENT)
    .map(({ value }) => {
      const { sequence, message } = value as { sequence: number; message: string };
      return [sequence, message];
    });
}

const span = (spanId: string, attributes = {}) =>
  ({ name: 'chat', spanId, attributes, status: 'ok' }) as const;

describe('a hook of the value that a context call reads', () => {
  it('can record a log: each log gets its own sequence number, in the order of recording', () => {
    const ctx = trialContext();
    ctx.log('outer', {
      toJSON() {
        ctx.log('inner');
        return 1;
      },
    });
    ctx.log('after');

    expect(logsOf(ctx)).toEqual([
      [1, 'inner'],
      [2, 'outer'],
      [3, 'after'],
    ]);
  });

  it('counts the bytes of a nested log before it checks the total', () => {
    const ctx = trialContext();
    const text = 'x'.repeat(8000);
    // 31 logs of about 8 kB fit. The nested log is the 32nd and fits. The call that holds the hook
    // is the 33rd by then: its entry does not fit, and the call refuses it.
    for (let count = 0; count < 31; count++) ctx.log(text);
    expect(() =>
      ctx.log(text, {
        toJSON() {
          ctx.log(text);
          return 1;
        },
      }),
    ).toThrow(`total payloads must not exceed ${MAX_LOG_BYTES} UTF-8 bytes`);
    expect(logsOf(ctx)).toHaveLength(32);
  });

  it('refuses a span from a getter of a span, and records the next span', () => {
    const ctx = trialContext();
    const attributes = {
      get value() {
        ctx.span(span('same'));
        return 1;
      },
    };

    expect(() => ctx.span(span('same', attributes))).toThrow(
      'ctx.span: called from a getter of the span that another ctx.span call is reading',
    );
    expect(ctx.spans).toEqual([]);
    ctx.span(span('same'));
    expect(ctx.spans.map(({ spanId }) => spanId)).toEqual(['same']);
  });
});
