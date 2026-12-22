import { Clipboard } from '@capacitor/clipboard';
import { parseShareInvitation } from '../device-v2/sharing/invitation-link';
import { parseConsoleLink } from './device-console.service';

export type PastedShare = { kind: 'invitation'; code: string } | { kind: 'console'; token: string };

// Only match complete links. A bare string on the system clipboard might
// belong to another application. Bare codes belong in the manual dialog.
export function pastedShare(value: unknown, webBase: string): PastedShare | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  const text = value.trim();
  const code = text.startsWith('diandeng://share/') && parseShareInvitation(text);
  if (code) return { kind: 'invitation', code };
  const token = parseConsoleLink(text);
  if (token) return { kind: 'console', token };
  if (!webBase) return null;
  try {
    const base = new URL('s/', webBase.replace(/\/?$/, '/'));
    if (base.username || base.password || !text.startsWith(base.href)) return null;
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) return null;
    const segment = text.slice(base.href.length);
    const webToken = parseConsoleLink('diandeng://console/' + segment);
    return webToken && webToken === segment ? { kind: 'console', token: webToken } : null;
  } catch { return null; }
}

// Only the explicit Receive Share gesture can initiate a clipboard read.
// A denied or slow bridge leaves manual paste available.
export async function readPastedShare(webBase: string): Promise<PastedShare | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Clipboard.read(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2500); }),
    ]);
    return result && (!result.type || result.type.startsWith('text/'))
      ? pastedShare(result.value, webBase) : null;
  } catch {
    return null;
  } finally { clearTimeout(timer); }
}
