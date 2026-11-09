import type { ModelReply } from '@trialkit/core';
import { isInfrastructureError } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import {
  modelCallFailed,
  parseChoice as readChoice,
  parseVerdict as readVerdict,
} from '../src/reply.js';

/** The error that `action` throws. A throw of anything else, or no throw, fails the test. */
function thrown(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('the action did not throw');
}

/** The message of a reply that the judge cannot read. It must end the trial in `error`. */
function unreadable(action: () => unknown): string {
  const error = thrown(action);
  expect(isInfrastructureError(error)).toBe(true);
  return error.message;
}

const PREFIX = 'judge reply unreadable: ';

/** A reply with the `model` that every reply has. The tests give the fields that the parser reads. */
const replyOf = (fields: { text: string; json?: unknown }): ModelReply => ({
  model: 'fake:judge',
  ...fields,
});
const parseVerdict = (fields: { text: string; json?: unknown }) => readVerdict(replyOf(fields));
const parseChoice = (
  fields: { text: string; json?: unknown },
  scores: ReadonlyMap<string, number>,
) => readChoice(replyOf(fields), scores);
const GOOD = '{"reason":"fine","pass":true}';
const labels = new Map([
  ['good', 1],
  ['bad', 0],
]);

describe('parseVerdict', () => {
  it('reads the structured output when it is an object, and the text when it is not', () => {
    expect(parseVerdict({ text: '', json: { reason: 'r', pass: false } })).toEqual({
      reason: 'r',
      pass: false,
    });
    // A structured output that is not an object does not hide the text.
    expect(parseVerdict({ text: GOOD, json: 5 })).toEqual({ reason: 'fine', pass: true });
    expect(parseVerdict({ text: `  ${GOOD}\n` })).toEqual({ reason: 'fine', pass: true });
  });

  it.each([
    ['LF', '```json\n{"reason":"fine","pass":true}\n```'],
    ['CRLF', '```json\r\n{"reason":"fine","pass":true}\r\n```'],
    ['spaces around the fence marks', '```json  \n{"reason":"fine","pass":true}\n  ```'],
    ['white space around the fence', '\n\n```json\n{"reason":"fine","pass":true}\n```\n'],
  ])('reads one fence of json, with %s', (_name, text) => {
    expect(parseVerdict({ text })).toEqual({ reason: 'fine', pass: true });
  });

  // The reply is the JSON, or one fence around it. Nothing else may stand next to the JSON.
  it.each([
    ['text before the fence', `Here you go:\n\`\`\`json\n${GOOD}\n\`\`\``],
    ['text after the fence', `\`\`\`json\n${GOOD}\n\`\`\`\nHope that helps.`],
    ['a fence of another language', `\`\`\`js\n${GOOD}\n\`\`\``],
    ['a fence without a language', `\`\`\`\n${GOOD}\n\`\`\``],
    ['two fences', `\`\`\`json\n${GOOD}\n\`\`\`\n\`\`\`json\n${GOOD}\n\`\`\``],
  ])('does not read %s', (_name, text) => {
    expect(unreadable(() => parseVerdict({ text }))).toMatch(
      /^judge reply unreadable: the reply is not valid JSON: /,
    );
  });

  it('says that a reply with no text is not JSON', () => {
    expect(unreadable(() => parseVerdict({ text: undefined as never }))).toBe(
      `${PREFIX}the reply is not valid JSON: ""`,
    );
    expect(unreadable(() => parseVerdict({ text: '', json: 5 }))).toBe(
      `${PREFIX}the reply is not valid JSON: ""`,
    );
  });

  it('keeps the parse error as the cause of a reply that is not JSON', () => {
    const error = thrown(() => parseVerdict({ text: 'not json' }));
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(error.message).toBe(`${PREFIX}the reply is not valid JSON: "not json"`);
  });

  it.each([
    ['an array', '[1]', '"[1]"'],
    ['a string', '"x"', '"\\"x\\""'],
    ['a number', '5', '"5"'],
    ['null', 'null', '"null"'],
  ])('refuses JSON that is %s, with no cause', (_name, text, shown) => {
    const error = thrown(() => parseVerdict({ text }));
    expect(error.message).toBe(`${PREFIX}the reply is not a JSON object: ${shown}`);
    expect(Object.hasOwn(error, 'cause')).toBe(false);
  });

  it.each([
    ['one field', '{"reason":"r"}', 'missing field "pass"'],
    ['two fields', '{}', 'missing fields "reason", "pass"'],
    ['one field more', '{"reason":"r","pass":true,"score":1}', 'unexpected field "score"'],
    ['two fields more', '{"reason":"r","pass":true,"a":1,"b":2}', 'unexpected fields "a", "b"'],
  ])('names the fields that are missing or too many: %s', (_name, text, detail) => {
    expect(unreadable(() => parseVerdict({ text }))).toBe(`${PREFIX}${detail}`);
  });

  it('wants a text for the reason and a boolean for pass', () => {
    expect(unreadable(() => parseVerdict({ text: '{"reason":5,"pass":true}' }))).toBe(
      `${PREFIX}"reason" must be a string, got 5`,
    );
    expect(unreadable(() => parseVerdict({ text: '{"reason":"r","pass":"yes"}' }))).toBe(
      `${PREFIX}"pass" must be a boolean, got "yes"`,
    );
    expect(unreadable(() => parseVerdict({ text: '{"reason":"r","pass":1}' }))).toBe(
      `${PREFIX}"pass" must be a boolean, got 1`,
    );
  });
});

describe('parseChoice', () => {
  it('gives the label and its score', () => {
    expect(parseChoice({ text: '{"reason":"r","label":"bad"}' }, labels)).toEqual({
      reason: 'r',
      label: 'bad',
      value: 0,
    });
    expect(parseChoice({ text: '', json: { reason: 'r', label: 'good' } }, labels)).toEqual({
      reason: 'r',
      label: 'good',
      value: 1,
    });
  });

  it.each([
    ['a label that is not listed', '"meh"', '"meh"'],
    ['the label in another case', '"Good"', '"Good"'],
    ['a name of Object.prototype', '"constructor"', '"constructor"'],
    ['a label that is no text', '5', '5'],
    ['a null label', 'null', 'null'],
  ])('lists the labels when it reads %s', (_name, label, shown) => {
    expect(unreadable(() => parseChoice({ text: `{"reason":"r","label":${label}}` }, labels))).toBe(
      `${PREFIX}"label" must be one of "good", "bad", got ${shown}`,
    );
  });

  it('wants a text for the reason, and exactly the fields reason and label', () => {
    expect(unreadable(() => parseChoice({ text: '{"reason":1,"label":"good"}' }, labels))).toBe(
      `${PREFIX}"reason" must be a string, got 1`,
    );
    expect(unreadable(() => parseChoice({ text: '{"reason":"r","pass":true}' }, labels))).toBe(
      `${PREFIX}missing field "label"`,
    );
  });
});

describe('modelCallFailed', () => {
  it('is an infrastructure error with the message of the call, whatever the call threw', () => {
    for (const cause of [new Error('boom'), Object.assign(new Error('x'), { status: 503 })]) {
      const error = modelCallFailed('judge', cause);
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toBe(`judge model call failed: ${cause.message}`);
      expect(error.cause).toBe(cause);
    }
  });

  it('describes a value that is no error, and keeps no cause for undefined', () => {
    const text = modelCallFailed('judge', 'rate limited');
    expect(isInfrastructureError(text)).toBe(true);
    expect(text.message).toBe('judge model call failed: "rate limited"');
    expect(text.cause).toBe('rate limited');

    const nothing = modelCallFailed('judge', undefined);
    expect(isInfrastructureError(nothing)).toBe(true);
    expect(Object.hasOwn(nothing, 'cause')).toBe(false);
  });
});
