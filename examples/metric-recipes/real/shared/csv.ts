// CSV and TSV rows for pinned public datasets. Quoted fields keep their text.

/**
 * The rows of a delimited text (RFC 4180 quoting). A byte order mark at the start is dropped.
 * The default separator is a comma; TSV uses a tab. A quote outside the rule is an error.
 */
export function parseCsv(text: string, delimiter: ',' | '\t' = ','): string[][] {
  const token =
    delimiter === '\t'
      ? /("(?:[^"]|"")*"|[^"\t\r\n]*)(\t|\r\n|\n|\r|$)/gy
      : /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|\n|\r|$)/gy;
  const source = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let position = 0;
  while (position < source.length) {
    token.lastIndex = position;
    const match = token.exec(source);
    if (match === null) throw new SyntaxError(`CSV is malformed at character ${position}`);
    const [whole, field = '', end = ''] = match;
    row.push(field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);
    position += whole.length;
    if (end !== delimiter) {
      rows.push(row);
      row = [];
    }
  }
  // A text that ends with a delimiter ends with an empty field.
  if (row.length > 0) rows.push([...row, '']);
  return rows;
}
