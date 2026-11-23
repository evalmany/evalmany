// Helpers that the properties share: the answer of a TypeScript function in the form of the
// oracle's (`{ ok }` or `{ err }`), and the comparison of the two answers.

/** The text, cut after `max` characters, with its length when it was cut. */
export function clip(text, max = 400) {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;
}

/** What `work` returns as `{ ok }`, or what it throws as `{ err }`: the class and the message. */
export function attempt(work) {
  try {
    return { ok: work() };
  } catch (error) {
    return { err: `${error?.name}: ${error?.message}` };
  }
}

/** The answer with the name of the class and of the function that raised an error cut off. */
export function reasonOf(answer) {
  if (!('err' in answer)) return answer;
  return { err: answer.err.replace(/^\w+: (?:\w+: )?/, '') };
}

/** The `ok` of an oracle reply. A Python exception (`{ err }`) stops the property here, with its text. */
export function okOf(reply) {
  if (!('ok' in reply)) throw new Error(`Python raised ${reply.err}`);
  return reply.ok;
}

/** Where two texts first differ: the place, and the text around it in each. */
export function firstDifference(actual, expected) {
  let index = 0;
  while (index < actual.length && actual[index] === expected[index]) index++;
  const start = Math.max(0, index - 50);
  const near = (text) => JSON.stringify(text.slice(start, index + 100));
  return `${index}: TypeScript ${near(actual)}, Python ${near(expected)}`;
}

/** Throws when the two answers are not the same JSON. */
export function expectSame(ts, py, what = '') {
  const [a, b] = [JSON.stringify(ts), JSON.stringify(py)];
  if (a === b) return;
  throw new Error(`${clip(what)}\n    TypeScript: ${clip(a)}\n    Python:     ${clip(b)}`);
}
