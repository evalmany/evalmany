import type { Span } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  PANEL_BYTES,
  parseStepsQuery,
  type RunSide,
  stepsOf,
  stepsPanel,
  stepsUrl,
  trajectoryCell,
} from '../src/page/trajectory.js';
import { hostile, modelSpan, present, span, toolSpan } from './page-fixtures.js';

const target = { side: 'single', runId: 'run-1', caseIndex: 0, trial: 1 } as const;

function entities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

/** The names of the steps in a panel, in the order shown. */
function names(panel: string): string[] {
  return [...panel.matchAll(/<strong>([^<]*)<\/strong>/g)].map(([, name]) => present(name, 'name'));
}

function manySpans(count: number): Span[] {
  return Array.from({ length: count }, (_, index) => span(`step-${index}`));
}

describe('steps of a trial', () => {
  it('lists tool, model and other spans in the order that the trial recorded them', () => {
    const spans = [
      modelSpan('gpt'),
      toolSpan('search', { q: 'x' }, { hits: 1 }),
      span('plan'),
      toolSpan('fetch'),
      modelSpan('gpt'),
    ];
    expect(stepsOf(spans, 0, 10)).toEqual([
      { kind: 'model', name: 'gpt' },
      { kind: 'tool', name: 'search', arguments: { q: 'x' }, result: { hits: 1 } },
      { kind: 'span', name: 'plan' },
      { kind: 'tool', name: 'fetch' },
      { kind: 'model', name: 'gpt' },
    ]);
  });

  it('keeps the record order when the spans have no times, and when the times disagree', () => {
    const spans = [
      span('late', {}, { start: 900, end: 950 }),
      span('early', {}, { start: 1, end: 2 }),
      span('none'),
    ];
    expect(stepsOf(spans, 0, 10).map(({ name }) => name)).toEqual(['late', 'early', 'none']);
  });

  it('names a tool or a model without a name attribute by its span', () => {
    const tool = span('execute_tool lookup', { 'gen_ai.operation.name': 'execute_tool' });
    const model = span('chat unknown', { 'gen_ai.operation.name': 'chat' });
    expect(stepsOf([tool, model], 0, 2)).toEqual([
      { kind: 'tool', name: 'execute_tool lookup' },
      { kind: 'model', name: 'chat unknown' },
    ]);
  });

  it('marks a span that ended in error with its error type, or with error', () => {
    const typed = span('x', { 'error.type': 'TimeoutError' }, { status: 'error' });
    const plain = toolSpan('y', undefined, undefined, { status: 'error' });
    const ok = span('z', { 'error.type': 'ignored' });
    expect(stepsOf([typed, plain, ok], 0, 3).map(({ error }) => error)).toEqual([
      'TimeoutError',
      'error',
      undefined,
    ]);
  });

  it('gives a duration only when the span has both times', () => {
    const spans = [
      span('both', {}, { start: 10, end: 130 }),
      span('start only', {}, { start: 10 }),
      span('end only', {}, { end: 10 }),
      span('neither'),
    ];
    expect(stepsOf(spans, 0, 4).map(({ durationMs }) => durationMs)).toEqual([
      120,
      undefined,
      undefined,
      undefined,
    ]);
    const text = trajectoryCell(spans, target).text;
    expect(text.match(/class="time"/g)).toHaveLength(1);
    expect(text).toContain('120 ms');
  });

  it.each([
    [0.4, '&lt;1 ms'],
    [999, '999 ms'],
    [1500, '1.5 s'],
  ])('shows a duration of %f ms as %s', (milliseconds, shown) => {
    const text = trajectoryCell([span('s', {}, { start: 0, end: milliseconds })], target).text;
    expect(text).toContain(`<span class="time">${shown}</span>`);
  });
});

describe('the trajectory in a grid cell', () => {
  it.each([[undefined], [[]]])('says that no trajectory was recorded for spans %j', (spans) => {
    const text = trajectoryCell(spans, target).text;
    expect(text).toContain('No trajectory recorded');
    expect(text).not.toMatch(/no tool calls/i);
    expect(text).not.toContain('<details>');
  });

  it('shows the number of model calls and only the first five steps', () => {
    const spans = [modelSpan('m'), ...manySpans(6), modelSpan('m')];
    const text = trajectoryCell(spans, target).text;
    expect(text).toContain('Trajectory: 2 model calls, 8 steps');
    expect(names(text)).toEqual(['m', 'step-0', 'step-1', 'step-2', 'step-3']);
  });

  it('counts one model call and one step in the singular, and no model call as 0', () => {
    expect(trajectoryCell([modelSpan('m')], target).text).toContain('1 model call, 1 step');
    expect(trajectoryCell([toolSpan('t')], target).text).toContain('0 model calls, 1 step');
  });

  it('shows a short form of the arguments and the result', () => {
    const long = 'y'.repeat(5000);
    const text = trajectoryCell([toolSpan('t', { q: 1 }, long)], target).text;
    expect(text).toContain('<code class="args">{&quot;q&quot;:1}</code>');
    const shown = present(/<code class="result">([^<]*)<\/code>/.exec(text)?.[1], 'result');
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(100);
    expect(shown.endsWith('…')).toBe(true);
  });

  it('asks for the steps of its own trial in "All steps"', () => {
    const where = { side: 'draft', runId: 'run-2', caseIndex: 42, trial: 3 } as const;
    const text = trajectoryCell([modelSpan('m')], where).text;
    const url = present(/hx-get="([^"]*)"/.exec(text)?.[1], 'hx-get');
    expect(parseStepsQuery(new URL(entities(url), 'http://studio').searchParams)).toEqual({
      target: where,
      from: 0,
    });
  });

  it('keeps hostile span names, models, values and errors inert', () => {
    const spans = [
      modelSpan(hostile),
      toolSpan(hostile, { [hostile]: hostile }, hostile),
      span(hostile, { 'error.type': hostile }, { status: 'error' }),
    ];
    for (const text of [
      trajectoryCell(spans, target).text,
      present(stepsPanel(spans, target, 0), 'panel'),
    ]) {
      expect(text).not.toContain('<script>');
      expect(text).not.toContain('" hx-get="/steal"');
      expect(text).not.toContain('</textarea>');
      expect(text).toContain('&lt;script&gt;');
    }
  });
});

describe('the All steps panel', () => {
  it('pages 16 steps at a time, in order, and ends without a button', () => {
    const spans = manySpans(40);
    const shown: string[] = [];
    let from = 0;
    for (const [expectedFirst, expectedCount, left] of [
      [1, 16, 24],
      [17, 16, 8],
      [33, 8, undefined],
    ] as const) {
      const panel = present(stepsPanel(spans, target, from), 'panel');
      expect(panel).toContain(`<ol class="steps all" start="${expectedFirst}">`);
      const page = names(panel);
      expect(page).toHaveLength(expectedCount);
      shown.push(...page);
      const more = /More steps \((\d+) left\)/.exec(panel);
      expect(more?.[1] === undefined ? undefined : Number(more[1])).toBe(left);
      from += expectedCount;
      if (left !== undefined) {
        const url = present(/hx-get="([^"]*)"/.exec(panel)?.[1], 'hx-get');
        expect(parseStepsQuery(new URL(entities(url), 'http://studio').searchParams)).toEqual({
          target,
          from,
        });
      }
    }
    expect(shown).toEqual(spans.map(({ name }) => name));
  });

  it.each([40, 41, 1000])('has no step number %i in a trial of 40 steps', (from) => {
    expect(stepsPanel(manySpans(40), target, from)).toBeUndefined();
  });

  it('clips each value to 1 KiB', () => {
    const text = stepsPanel([toolSpan('t', 'a'.repeat(5000), 'b'.repeat(5000))], target, 0) ?? '';
    for (const part of ['args', 'result']) {
      const shown = present(
        new RegExp(`<code class="${part}">([^<]*)</code>`).exec(text)?.[1],
        part,
      );
      expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(1024);
      expect(shown.endsWith('…')).toBe(true);
    }
  });

  it('clips between characters when a value has multi-byte characters', () => {
    const text = stepsPanel([toolSpan('t', '€'.repeat(2000))], target, 0) ?? '';
    const shown = present(/<code class="args">([^<]*)<\/code>/.exec(text)?.[1], 'args');
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(1024);
    expect(shown).toMatch(/^€+…$/);
  });

  it('ends a page before 64 KiB and continues from the first step that it left out', () => {
    // Each quote becomes `&quot;`: a value of 1 KiB takes 6 KiB, so 16 steps need far more than 64 KiB.
    const heavy = '"'.repeat(1024);
    const spans = Array.from({ length: 40 }, (_, index) => toolSpan(`step-${index}`, heavy, heavy));
    const shown: string[] = [];
    let from = 0;
    let pages = 0;
    while (from < spans.length) {
      const panel = present(stepsPanel(spans, target, from), 'panel');
      expect(Buffer.byteLength(panel)).toBeLessThanOrEqual(PANEL_BYTES);
      const page = names(panel);
      expect(page.length).toBeLessThan(16);
      expect(page.length).toBeGreaterThan(0);
      shown.push(...page);
      from += page.length;
      pages += 1;
      const url = /hx-get="([^"]*)"/.exec(panel)?.[1];
      if (from < spans.length) {
        expect(
          parseStepsQuery(new URL(entities(present(url, 'hx-get')), 'http://studio').searchParams)
            ?.from,
        ).toBe(from);
      } else {
        expect(url).toBeUndefined();
      }
    }
    expect(pages).toBeGreaterThan(3);
    expect(shown).toEqual(spans.map((_, index) => `step-${index}`));
  });

  it('shows tool errors and durations in the panel too', () => {
    const spans = [
      toolSpan('t', undefined, undefined, { status: 'error', start: 5, end: 25 }),
      span('no times'),
    ];
    const text = stepsPanel(spans, target, 0) ?? '';
    expect(text).toContain('<span class="failed">error</span>');
    expect(text.match(/class="time"/g)).toHaveLength(1);
    expect(text).toContain('20 ms');
  });
});

describe('the steps query', () => {
  it.each(['single', 'saved', 'draft'] as const satisfies readonly RunSide[])(
    'round-trips a request for the side %s',
    (side) => {
      for (const runId of ['run-1', 'r&x', 'x'.repeat(128)]) {
        for (const caseIndex of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
          const where = { side, runId, caseIndex, trial: 12 };
          const url = new URL(stepsUrl(where, 32), 'http://studio');
          expect(url.pathname).toBe('/trajectory');
          expect(parseStepsQuery(url.searchParams)).toEqual({ target: where, from: 32 });
        }
      }
    },
  );

  it.each([
    ['side=other&run=r&case=0&trial=1&from=0'],
    ['run=r&case=0&trial=1&from=0'],
    ['side=single&case=0&trial=1&from=0'],
    ['side=single&run=&case=0&trial=1&from=0'],
    [`side=single&run=${'x'.repeat(129)}&case=0&trial=1&from=0`],
    ['side=single&run=r&trial=1&from=0'],
    ['side=single&run=r&case=0&from=0'],
    ['side=single&run=r&case=0&trial=1'],
    ['side=single&run=r&case=-1&trial=1&from=0'],
    ['side=single&run=r&case=1.5&trial=1&from=0'],
    ['side=single&run=r&case=01&trial=1&from=0'],
    ['side=single&run=r&case=9007199254740992&trial=1&from=0'],
    ['side=single&run=r&case=0&trial=0&from=0'],
    ['side=single&run=r&case=0&trial=-1&from=0'],
    ['side=single&run=r&case=0&trial=1.5&from=0'],
    ['side=single&run=r&case=0&trial=01&from=0'],
    ['side=single&run=r&case=0&trial=1&from=-1'],
    ['side=single&run=r&case=0&trial=1&from=1.5'],
    ['side=single&run=r&case=0&trial=1&from='],
    [`side=single&run=r&case=0&trial=${'9'.repeat(17)}&from=0`],
  ])('refuses the query %s', (query) => {
    expect(parseStepsQuery(new URLSearchParams(query))).toBeUndefined();
  });
});
