/** JavaScript source that `js` splices in as is. */
export class JsCode {
  constructor(readonly source: string) {}

  toString(): string {
    return this.source;
  }
}

/** Mark `source`, such as an identifier, as code, so `js` splices it in instead of quoting it. */
export function code(source: string): JsCode {
  return new JsCode(source);
}

// `/` stays: with `<` escaped no `</script>` or `<!--` can form, and the generated paths stay readable.
const ESCAPES = new Map([
  ['<', '\\u003C'],
  ['>', '\\u003E'],
  ['\u2028', '\\u2028'],
  ['\u2029', '\\u2029'],
]);

function rejectProtoKey(key: string, value: unknown): unknown {
  // JSON.parse makes this key an own property, but an object literal sets the prototype with it.
  if (key === '__proto__') {
    throw new TypeError('js: an object with a "__proto__" key has no literal form.');
  }
  return value;
}

/** `value` as a JavaScript expression: its JSON, with the characters that could close a `<script>` escaped. */
export function jsLiteral(value: unknown): string {
  const json = JSON.stringify(value, rejectProtoKey) as string | undefined;
  if (json === undefined) {
    if (value === undefined) {
      return 'undefined';
    }
    throw new TypeError(`js: a ${typeof value} has no literal form.`);
  }
  let out = '';
  for (const char of json) {
    out += ESCAPES.get(char) ?? char;
  }
  return out;
}

function fragments(value: unknown): JsCode[] | null {
  if (value instanceof JsCode) {
    return [value];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  for (const item of value) {
    if (!(item instanceof JsCode)) {
      throw new TypeError('js: an interpolated array must hold js`` or code() fragments; pass a value array through code(jsLiteral(…)).');
    }
  }
  return value as JsCode[];
}

function dedent(strings: readonly string[]): string[] {
  const first = strings[0]!.slice(1);
  let width = 0;
  while (first[width] === ' ' || first[width] === '\t') {
    width++;
  }
  const indent = first.slice(0, width);
  return strings.map((part, i) =>
    (i === 0 ? first : part)
      .split('\n')
      .map((line, j) => ((j > 0 || i === 0) && line.startsWith(indent) ? line.slice(indent.length) : line))
      .join('\n'),
  );
}

/**
 * Tagged template for generated modules. A value becomes a literal (`jsLiteral`); a `JsCode`, or an array of them one
 * per line, is spliced in at the placeholder's indentation, and an empty array alone on its line drops the line. A
 * template that opens with a line break is dedented to its first line.
 */
export function js(strings: TemplateStringsArray, ...values: unknown[]): JsCode {
  const block = strings[0]!.startsWith('\n');
  const parts = block ? dedent(strings) : [...strings];
  let out = parts[0]!;
  values.forEach((value, i) => {
    let next = parts[i + 1]!;
    const lineStart = out.lastIndexOf('\n') + 1;
    const indent = out.slice(lineStart);
    const blankBefore = indent.trim() === '';
    const spliced = fragments(value);
    if (spliced === null) {
      out += jsLiteral(value);
    } else if (spliced.length === 0 && blankBefore && next.startsWith('\n')) {
      out = out.slice(0, lineStart);
      next = next.slice(1);
    } else {
      out += spliced
        .map(({ source }) => (source.endsWith('\n') ? source.slice(0, -1) : source))
        .join('\n')
        .split('\n')
        .join(`\n${blankBefore ? indent : ''}`);
    }
    out += next;
  });
  if (block) {
    const lastBreak = out.lastIndexOf('\n');
    if (out.slice(lastBreak + 1).trim() === '') {
      out = out.slice(0, lastBreak + 1);
    }
  }
  return new JsCode(out);
}
