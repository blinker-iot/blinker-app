import { Clipboard } from '@capacitor/clipboard';
import { Capacitor } from '@capacitor/core';
import type { NavController } from '@ionic/angular/standalone';
import type { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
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

// The manual dialog is the only paste target that accepts a bare invitation code.
export function enteredShare(value: unknown, webBase: string): PastedShare | null {
  const link = pastedShare(value, webBase);
  if (link) return link;
  const code = parseShareInvitation(value);
  if (code) return { kind: 'invitation', code };

  // Only the explicit Open button may strip a short chat introduction.
  // Match a single, final URL. Never scan arbitrary text for a bare code.
  if (typeof value !== 'string' || value.length > 512) return null;
  const message = /^[\p{L}\p{N} \t，、-]{1,80}(?:[：:]|\s)\s*((?:diandeng|https?):\/\/\S+)$/u.exec(value.trim());
  return message ? pastedShare(message[1].replace(/[。！]$/, ''), webBase) : null;
}

export const consoleLinkUnavailable = '当前版本未开放多人查看。加入设备请让所有者发送邀请链接。';

// The preview page owns the first read. A rejected transition must not leave
// a proof pending for the next navigation or erase a newer invitation.
export async function openPastedInvitation(
  flow: DeviceV2ShareInvitationService, nav: Pick<NavController, 'navigateForward'>,
  code: string, source: 'home' | 'manual',
): Promise<boolean> {
  const abandon = flow.preparePastedInvitation(code, source);
  if (!abandon) return false;
  let opened = false;
  try {
    opened = await nav.navigateForward('/share-invitation');
    return opened;
  } finally {
    if (!opened) abandon();
  }
}

// Only the explicit Receive Share gesture can initiate a clipboard read.
// A denied or slow bridge leaves manual paste available.
export async function readPastedShare(webBase: string): Promise<PastedShare | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A browser clipboard item may list HTML before its plain text flavor.
    // Make one read per gesture, including when the browser denies access.
    const read = !Capacitor.isNativePlatform() && typeof navigator !== 'undefined' && navigator.clipboard?.readText
      ? navigator.clipboard.readText().then(value => ({ type: 'text/plain', value }))
      : Clipboard.read();
    const result = await Promise.race([
      read, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2500); }),
    ]);
    return result && (!result.type || result.type === 'text/plain' || result.type === 'text')
      ? pastedShare(result.value, webBase) : null;
  } catch {
    return null;
  } finally { clearTimeout(timer); }
}
