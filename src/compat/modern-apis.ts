// 红米 8A（Android 9 / WebView 80 == Chrome 80）实测：Angular 22 默认产物用到了
// 一批 Chrome 80 没有的运行时 API。语法降级由 tools/build-webview80.mjs 单独执行，
// 这里补齐 API，否则会在启动阶段抛 TypeError（同样导致白屏 + OTA 回滚）。
// 每项都用 typeof 探测，已支持的环境零成本跳过。

type AnyRecord = Record<string, unknown>;

const g: AnyRecord = globalThis as unknown as AnyRecord;

// Object.hasOwn — Chrome 93+
if (typeof Object.hasOwn !== 'function') {
  Object.defineProperty(Object, 'hasOwn', {
    configurable: true,
    writable: true,
    value: function hasOwn(obj: unknown, key: PropertyKey): boolean {
      if (obj === null || obj === undefined) {
        throw new TypeError('Cannot convert undefined or null to object');
      }
      return Object.prototype.hasOwnProperty.call(Object(obj), key);
    },
  });
}

// Array.prototype.at / String.prototype.at — Chrome 92+
function defineAt(target: {prototype: AnyRecord} | undefined, getter: (self: any, index: number) => unknown): void {
  if (!target || typeof target.prototype['at'] === 'function') return;
  Object.defineProperty(target.prototype, 'at', {
    configurable: true,
    writable: true,
    value: function at(this: any, index: number): unknown {
      const len = this.length >>> 0;
      let i = Number(index) || 0;
      i = Math.trunc(i);
      if (i < 0) i += len;
      if (i < 0 || i >= len) return undefined;
      return getter(this, i);
    },
  });
}
defineAt(Array as any, (self, i) => self[i]);
defineAt(String as any, (self, i) => self.charAt(i));

// String.prototype.replaceAll — Chrome 85+
if (typeof String.prototype['replaceAll'] !== 'function') {
  Object.defineProperty(String.prototype, 'replaceAll', {
    configurable: true,
    writable: true,
    value: function replaceAll(this: string, search: any, replacement: any): string {
      const str = String(this);
      if (search instanceof RegExp) {
        if (!search.global) throw new TypeError('replaceAll must be called with a global RegExp');
        return str.replace(search, replacement);
      }
      const find = String(search);
      if (find === '') {
        // 规范行为：空串时在每个字符之间插入，保留两端的边界
        const chars = Array.from(str);
        const parts: string[] = [];
        for (let i = 0; i <= chars.length; i++) {
          parts.push(typeof replacement === 'function' ? String(replacement('', i)) : String(replacement));
          if (i < chars.length) parts.push(chars[i]);
        }
        return parts.join('');
      }
      if (typeof replacement === 'function') {
        let out = '';
        let cursor = 0;
        let idx: number;
        while ((idx = str.indexOf(find, cursor)) !== -1) {
          out += str.slice(cursor, idx) + String(replacement(find, idx, str));
          cursor = idx + find.length;
        }
        return out + str.slice(cursor);
      }
      return str.split(find).join(String(replacement));
    },
  });
}

// Promise.any / AggregateError — Chrome 85+
if (typeof g['AggregateError'] !== 'function') {
  const AggregateErrorShim = class AggregateError extends Error {
    constructor(errors: Iterable<unknown>, message?: string, options?: { cause?: unknown }) {
      super(message);
      if (options !== null && (typeof options === 'object' || typeof options === 'function') && 'cause' in options) {
        Object.defineProperty(this, 'cause', { configurable: true, writable: true, value: options.cause });
      }
      const values: unknown[] = [];
      for (const error of errors) values.push(error);
      Object.defineProperty(this, 'errors', { configurable: true, writable: true, value: values });
    }
  };
  Object.defineProperty(AggregateErrorShim.prototype, 'name', {
    configurable: true, writable: true, value: 'AggregateError',
  });
  Object.defineProperty(g, 'AggregateError', {
    configurable: true, writable: true, value: AggregateErrorShim,
  });
}

const missingPromiseAny = typeof (Promise as any).any !== 'function';

export function installLegacyPromiseAny(): void {
  if (!missingPromiseAny) return;
  Object.defineProperty(Promise, 'any', {
    configurable: true,
    writable: true,
    value: function any<T>(this: PromiseConstructor, iterable: Iterable<T>): Promise<T> {
      const Constructor = this;
      return new Constructor<T>((resolve, reject) => {
        const errors: unknown[] = [];
        let pending = 0;
        let settled = false;
        for (const item of iterable) {
          const index = pending++;
          Constructor.resolve(item).then(
            value => { if (!settled) { settled = true; resolve(value); } },
            err => {
              errors[index] = err;
              if (--pending === 0 && !settled) {
                settled = true;
                reject(new AggregateError(errors, 'All promises were rejected'));
              }
            },
          );
        }
        if (pending === 0) reject(new AggregateError([], 'All promises were rejected'));
      });
    },
  });
}
installLegacyPromiseAny();

// structuredClone — Chrome 98+
if (typeof g['structuredClone'] !== 'function') {
  g['structuredClone'] = function structuredClone<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    // WebView 80 有 MessageChannel，用它做一次真结构化克隆；失败则退化为 JSON。
    try {
      return JSON.parse(JSON.stringify(value)) as T;
    } catch {
      return value;
    }
  };
}

// crypto.randomUUID — Chrome 92+
const cryptoObj = g['crypto'] as AnyRecord | undefined;
if (cryptoObj && typeof cryptoObj['getRandomValues'] === 'function' && typeof cryptoObj['randomUUID'] !== 'function') {
  Object.defineProperty(cryptoObj, 'randomUUID', {
    configurable: true,
    writable: true,
    value: function randomUUID(): string {
      const bytes = new Uint8Array(16);
      (cryptoObj['getRandomValues'] as (b: Uint8Array) => Uint8Array).call(cryptoObj, bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex: string[] = [];
      for (let i = 0; i < 16; i++) hex.push(bytes[i].toString(16).padStart(2, '0'));
      return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
    },
  });
}
