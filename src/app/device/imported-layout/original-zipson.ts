// The old Blinker panel editor exports Zipson objects and arrays. Read only
// layout data, never executable code or arbitrary object prototypes. Account
// for expanded references, templates and repeats before allocating their data.
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
type Field = { name: string; nested?: Field[] };

export function decodeOriginalZipson(input: string): unknown {
  if (input.length > 256 * 1024) throw new RangeError();
  let pos = 0;
  let nodes = 32_768;
  let characters = 1024 * 1024;
  const strings: string[] = [];
  const integers: number[] = [];
  const floats: number[] = [];

  function charge(name: string): string {
    characters -= name.length;
    if (characters < 0) throw new RangeError();
    return name;
  }

  function integer(signed = false): number {
    const negative = signed && input[pos] === '-';
    if (negative) pos++;
    const start = pos;
    let value = 0;
    while (pos < input.length) {
      const digit = alphabet.indexOf(input[pos]);
      if (digit < 0) break;
      value = value * 62 + digit;
      if (++pos - start > 9 || !Number.isSafeInteger(value)) throw new RangeError();
    }
    if (pos === start) throw new SyntaxError();
    return negative ? -value : value;
  }

  function decimal(): number {
    const whole = integer(true);
    switch (input[pos++]) {
      case '.': return whole + integer(true) / 1000;
      case ',': {
        const start = pos;
        while (input[pos] >= '0' && input[pos] <= '9') pos++;
        if (pos === start || pos - start > 24) throw new SyntaxError();
        return Number((Object.is(whole, -0) ? '-0' : whole) + '.' + input.slice(start, pos));
      }
      default: throw new SyntaxError();
    }
  }

  function reference<T>(dictionary: T[]): T {
    const index = integer();
    if (index >= dictionary.length) throw new SyntaxError();
    return dictionary[index];
  }

  function text(): string {
    const marker = input[pos++];
    if (marker === 'ß') return charge(reference(strings));
    if (marker !== '¨' && marker !== '´') throw new SyntaxError();
    let value = '';
    while (pos < input.length) {
      const ch = input[pos++];
      if (ch === marker) {
        if (marker === '¨') strings.push(value);
        return charge(value);
      }
      if (ch === '\\') {
        if (input[pos] !== marker && input[pos] !== '\\') throw new SyntaxError();
        value += input[pos++];
      } else value += ch;
    }
    throw new SyntaxError();
  }

  function key(): string {
    const name = text();
    if (['__proto__', 'prototype', 'constructor'].includes(name)) throw new SyntaxError();
    return name;
  }

  // Object values still consume their explicit keys with an empty template.
  // Array records have no keys, so their template must consume a value.
  function template(depth: number, keyed = false): Field[] | undefined {
    if (input[pos] !== '¦') return undefined;
    pos++;
    if (depth > 20) throw new RangeError();
    const fields: Field[] = [];
    while (input[pos] !== '‡') {
      if (fields.length >= 32 || --nodes < 0) throw new RangeError();
      const name = key();
      if (fields.some(field => field.name === name)) throw new SyntaxError();
      fields.push({ name, nested: template(depth + 1) });
    }
    pos++;
    if (!fields.length && !keyed) throw new SyntaxError();
    return fields;
  }

  function read(depth: number, fields?: Field[]): unknown {
    if (depth > 20 || --nodes < 0) throw new RangeError();
    if (fields) {
      const result = Object.create(null);
      for (const { name, nested } of fields) result[charge(name)] = read(depth + 1, nested);
      return result;
    }

    const token = input[pos++];
    switch (token) {
      case '{': {
        const result = Object.create(null);
        let shape = template(depth + 1, true);
        while (shape || input[pos] !== '}') {
          if (shape && input[pos] === '—') {
            pos++;
            shape = undefined;
          } else {
            const name = key();
            if (name in result) throw new SyntaxError();
            result[name] = read(depth + 1, shape);
          }
        }
        pos++;
        return result;
      }
      case '|': {
        const items: unknown[] = [];
        let shape = template(depth + 1);
        let itemNodes = 0;
        let itemCharacters = 0;
        while (shape || input[pos] !== '÷') {
          const next = input[pos];
          if (shape && next === '—') {
            pos++;
            shape = undefined;
          } else if (next === 'þ' || next === '^') {
            pos++;
            const count = next === 'þ' ? 1 : integer();
            if (!items.length || !count) throw new SyntaxError();
            nodes -= count * itemNodes;
            characters -= count * itemCharacters;
            if (nodes < 0 || characters < 0) throw new RangeError();
            // The document reader deep-copies each occurrence before editing.
            for (let i = 0; i < count; i++) items.push(items[items.length - 1]);
          } else {
            const before = nodes;
            const chars = characters;
            items.push(read(depth + 1, shape));
            itemNodes = before - nodes;
            itemCharacters = chars - characters;
          }
        }
        pos++;
        return items;
      }
      case '¨': case '´': case 'ß':
        pos--;
        return text();
      case '¢': case '¤': {
        const value = integer(true);
        if (token === '¢') integers.push(value);
        return value;
      }
      case '£': case '¥': {
        const value = decimal();
        if (token === '£') floats.push(value);
        return value;
      }
      case 'º': return reference(integers);
      case 'Ý': return reference(floats);
      case '§': return null;
      case 'µ': return undefined;
      case '»': return true;
      case '«': return false;
      default:
        if (token >= 'À' && token <= 'Ò') return token.charCodeAt(0) - 201;
        throw new SyntaxError();
    }
  }

  const decoded = read(0);
  if (pos !== input.length) throw new SyntaxError();
  return decoded;
}
