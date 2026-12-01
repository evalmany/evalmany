// The editor and the form size check use the same text and JSON marker for each field.

export function configExpectsJson(value: unknown): boolean {
  return typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string';
}

export function caseExpectsJson(part: string, value: unknown): boolean {
  return part === 'tags' || typeof value !== 'string';
}

export function fieldUsesJson(value: unknown, expectsJson: boolean): boolean {
  // HTML replaces a raw NUL before the browser can submit the control.
  return expectsJson || (typeof value === 'string' && value.includes('\u0000'));
}

export function fieldText(value: unknown, json: boolean): string {
  return json ? (JSON.stringify(value, null, 2) ?? '') : String(value ?? '');
}

export function preserveFormText(previous: string, text: string): string {
  return text.replace(/\r\n?/g, '\n') === previous.replace(/\r\n?/g, '\n') ? previous : text;
}
