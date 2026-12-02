import { describeValue } from '@trialkit/core/util';

/** Index a decoded POST once. Only selection and version preserve repeated values. */
export class FormIndex {
  readonly selected: readonly string[];
  readonly versions: readonly string[];
  readonly #first = new Map<string, string>();

  constructor(entries: Iterable<readonly [string, string]>) {
    const selected: string[] = [];
    const versions: string[] = [];
    for (const [name, value] of entries) {
      if (name === 'selected') selected.push(value);
      else if (name === 'version') versions.push(value);
      else if (!this.#first.has(name)) this.#first.set(name, value);
    }
    this.selected = selected;
    this.versions = versions;
  }

  get(name: string): string | null {
    return this.#first.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.#first.has(name);
  }
}

type FieldKind = 'checkbox' | 'number' | 'text' | 'json';
export const CASE_VALUES = ['input', 'expected', 'tags'] as const;
export type CaseValue = (typeof CASE_VALUES)[number];

export function configField(index: number, value: unknown, form?: FormIndex): FormField {
  let kind: FieldKind = 'json';
  if (typeof value === 'boolean') kind = 'checkbox';
  else if (typeof value === 'number') kind = 'number';
  else if (typeof value === 'string') kind = 'text';
  return new FormField(`config.${index}`, kind, value, form);
}

export function caseField(
  index: number,
  part: 'id' | CaseValue,
  value: unknown,
  form?: FormIndex,
): FormField {
  const text = part === 'id' || (part !== 'tags' && typeof value === 'string');
  return new FormField(`case.${index}.${part}`, text ? 'text' : 'json', value, form);
}

/** One control as mounted, with the accepted value and the exact text of any POST. */
export class FormField {
  readonly name: string;
  readonly kind: FieldKind;
  readonly submitted: string | null | undefined;
  readonly #previous: unknown;

  constructor(name: string, kind: FieldKind, previous: unknown, form?: FormIndex) {
    this.name = name;
    this.kind = form?.has(`${name}.json`) ? 'json' : kind;
    this.submitted = form?.get(name);
    this.#previous = previous;
  }

  /** What to render and count on the wire. An unchecked box submits no value. */
  display(): { kind: FieldKind; text: string } {
    const { kind, submitted } = this;
    const previous = this.#previous;
    if (kind === 'checkbox') {
      const checked = submitted === undefined ? previous === true : submitted !== null;
      return { kind, text: checked ? 'on' : '' };
    }
    if (kind === 'json')
      return { kind, text: submitted ?? JSON.stringify(previous, null, 2) ?? '' };
    const text = submitted ?? String(previous ?? '');
    // HTML cannot hold a raw NUL. Escape this text, without treating it as submitted JSON.
    if (kind === 'text' && text.includes('\u0000')) {
      const exact = typeof previous === 'string' ? preserveFormText(previous, text) : text;
      return { kind: 'json', text: JSON.stringify(exact) };
    }
    return { kind, text };
  }

  decode(label: string, blankIsAbsent = false): unknown {
    const { kind, submitted } = this;
    if (kind === 'checkbox') return submitted != null;
    if (kind === 'number') {
      const value = Number(submitted);
      if (submitted == null || submitted.trim() === '' || !Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number, got ${describeValue(submitted)}`);
      }
      return value;
    }
    if (submitted == null) throw new Error(`${label} is missing`);
    if (kind === 'text') {
      const previous = this.#previous;
      return typeof previous === 'string' ? preserveFormText(previous, submitted) : submitted;
    }
    if (blankIsAbsent && submitted.trim() === '') return undefined;
    return JSON.parse(submitted) as unknown;
  }
}

function preserveFormText(previous: string, text: string): string {
  return text.replace(/\r\n?/g, '\n') === previous.replace(/\r\n?/g, '\n') ? previous : text;
}
