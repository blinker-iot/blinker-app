import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadOfficialLayout, officialTemplates, type OfficialTemplate } from './official-templates';

describe('bundled official template loading', () => {
  const item = officialTemplates[0];
  const original = { id: item.id, path: item.zipson.path, sha256: item.zipson.sha256 };
  let fetchMock: ReturnType<typeof vi.fn>;

  function respond(bytes: Uint8Array, ok = true) {
    const arrayBuffer = vi.fn(async () => Uint8Array.from(bytes).buffer);
    fetchMock.mockResolvedValue({ ok, arrayBuffer });
    return arrayBuffer;
  }

  function pin(bytes: Uint8Array) {
    (item.zipson as { sha256: string }).sha256 = createHash('sha256').update(bytes).digest('hex');
    return respond(bytes);
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('crypto', webcrypto);
  });

  afterEach(() => {
    (item as { id: string }).id = original.id;
    Object.assign(item.zipson, { path: original.path, sha256: original.sha256 });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(officialTemplates.map(template => [template.id, template] as const))(
    'returns the exact verified ZIPSON bytes for %s without device requests', async (_id, template) => {
      const bytes = Uint8Array.from(readFileSync(resolve(process.cwd(), 'src', template.zipson.path)));
      respond(bytes);
      const controller = new AbortController();
      const value = await loadOfficialLayout(template, controller.signal);

      expect(value).toBe(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(template.zipson.path, {
        signal: controller.signal,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
    },
  );

  it.each(['clone', 'unknown'] as const)('rejects a %s object before any request', async kind => {
    const candidate: OfficialTemplate = {
      ...item,
      id: kind === 'unknown' ? 'blinker-unknown' : item.id,
      zipson: { ...item.zipson },
    };
    await expect(loadOfficialLayout(candidate, new AbortController().signal)).rejects.toThrow('TEMPLATE_REFERENCE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['https://example.invalid/interface.zipson', 'assets/official-templates/../interface.zipson'])(
    'rejects a changed release path %s before any request', async path => {
      (item.zipson as { path: string }).path = path;
      await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow('TEMPLATE_REFERENCE');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('rejects an invalid catalog id before any request', async () => {
    (item as { id: string }).id = '../outside';
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow('TEMPLATE_REFERENCE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not consume a failed HTTP response body', async () => {
    const arrayBuffer = respond(new Uint8Array([1]), false);
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow('TEMPLATE_UNAVAILABLE');
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([0, 256 * 1024 + 1])('rejects an invalid body size of %s before hashing', async size => {
    respond(new Uint8Array(size));
    const digest = vi.spyOn(crypto.subtle, 'digest');
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow('TEMPLATE_SIZE');
    expect(digest).not.toHaveBeenCalled();
  });

  it('rejects different bytes even when they contain an otherwise valid layout', async () => {
    respond(new TextEncoder().encode('{"dashboard":[{"type":"tex","t0":"changed"}]}'));
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow('TEMPLATE_CHANGED');
  });

  it('rejects invalid UTF-8 after its exact byte hash matches', async () => {
    pin(new Uint8Array([0xc3, 0x28]));
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty layout', '{"dashboard":[]}', 'EMPTY_TEMPLATE'],
    ['credentials in unused metadata', '{"dashboard":[{"type":"tex","t0":"label"}],"metadata":{"deviceKey":"fixture"}}', 'PRIVATE_TEMPLATE_FIELD'],
  ])('runs the real layout validator for %s after hash verification', async (_name, text, error) => {
    pin(new TextEncoder().encode(text));
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow(error);
  });

  it('rejects malformed layout data even when its byte hash matches', async () => {
    pin(new TextEncoder().encode('{"dashboard":[null]}'));
    await expect(loadOfficialLayout(item, new AbortController().signal)).rejects.toThrow();
  });

  it('passes the caller cancellation to the only request without retrying', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const pending = loadOfficialLayout(item, controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejection;
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(item.zipson.path, expect.objectContaining({
      signal: controller.signal, credentials: 'omit', redirect: 'error',
    }));
  });
});
