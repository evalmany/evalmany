import { describe, expect, it } from 'vitest';
import { SelectorNames } from '../src/selector-names.js';

describe('SelectorNames', () => {
  it('counts the tests that one name selects for one case', () => {
    const names = new SelectorNames();
    names.add('suite a', 'a');
    names.add('suite a', 'a');
    expect(names.get('suite a')).toEqual({ identity: 'a', count: 2 });
  });

  it('knows no name that no test has', () => {
    expect(new SelectorNames().get('suite a')).toBeUndefined();
  });

  it('refuses a name that two different cases share, also for a later add of the first', () => {
    const names = new SelectorNames();
    names.add('suite a', 'a');
    names.add('suite a', 'b');
    names.add('suite a', 'a');
    expect(names.get('suite a')).toBeUndefined();
  });

  it('refuses a name that a test with no case identity shares, before or after the case', () => {
    const names = new SelectorNames();
    names.add('first', 'a');
    names.add('first', undefined);
    names.add('second', undefined);
    names.add('second', 'a');
    expect(names.get('first')).toBeUndefined();
    expect(names.get('second')).toBeUndefined();
  });
});
