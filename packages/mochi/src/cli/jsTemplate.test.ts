import { describe, expect, test } from 'bun:test';
import { code, js, jsLiteral } from './jsTemplate';

async function evaluate(source: string): Promise<unknown> {
  const url = `data:text/javascript;base64,${Buffer.from(`export default ${source};`).toString('base64')}`;
  return ((await import(url)) as { default: unknown }).default;
}

describe('jsLiteral', () => {
  const hostile = ['"', '\\', '`', '${process.exit(1)}', '</script><script>alert(1)</script>', '<!--', '-->', '\u2028\u2029', '\n\r\t\0', '💥'];

  test.each(hostile)('round-trips %p', async (value) => {
    expect(await evaluate(jsLiteral(value))).toBe(value);
    expect(await evaluate(jsLiteral({ [value]: [value] }))).toEqual({ [value]: [value] });
  });

  test('leaves nothing that can close or open a script tag', () => {
    const source = jsLiteral({ a: '</script>', b: '<!-- -->', c: '\u2028\u2029' });
    for (const unsafe of ['<', '>', '\u2028', '\u2029']) {
      expect(source).not.toContain(unsafe);
    }
    expect(jsLiteral('./ssr/a.js')).toBe('"./ssr/a.js"');
  });

  test('emits JSON values and undefined', () => {
    expect(jsLiteral(null)).toBe('null');
    expect(jsLiteral(3000)).toBe('3000');
    expect(jsLiteral(undefined)).toBe('undefined');
  });

  test('refuses a "__proto__" key, which an object literal would turn into the prototype', () => {
    expect(() => jsLiteral(JSON.parse('{"a":{"__proto__":1}}'))).toThrow('"__proto__"');
  });

  test('refuses values without a literal form', () => {
    expect(() => jsLiteral(() => 1)).toThrow('function');
    expect(() => jsLiteral(1n)).toThrow();
  });
});

describe('js', () => {
  test('quotes values and splices code', () => {
    expect(js`import ${code('t0')} from ${'./a "b".js'};`.source).toBe('import t0 from "./a \\"b\\".js";');
  });

  test('dedents a block and indents array fragments at their placeholder', () => {
    const rows = ['a', 'b'].map((p) => js`[${p}]: ${code(p)},`);
    const source = js`
      const x = {
        ${rows}
      };
    `.source;
    expect(source).toBe('const x = {\n  ["a"]: a,\n  ["b"]: b,\n};\n');
  });

  test('drops the line of an empty array, but not a value line', () => {
    const source = js`
      a;
      ${[]}
      b(${null});
    `.source;
    expect(source).toBe('a;\nb(null);\n');
  });

  test('indents a multi-line fragment as a whole', () => {
    const inner = js`
      if (x) {
        y();
      }
    `;
    expect(
      js`
      function f() {
        ${inner}
      }
    `.source,
    ).toBe('function f() {\n  if (x) {\n    y();\n  }\n}\n');
  });

  test('refuses an array of plain values', () => {
    expect(() => js`${['a']}`).toThrow('code(jsLiteral');
  });
});
