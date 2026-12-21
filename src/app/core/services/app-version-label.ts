import { signal } from '@angular/core';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

// A shared web bundle can run on an old APK. Only the installed Android
// package can identify its own label in the GitHub return chooser.
export async function installedBetaApp(): Promise<{ name: string; numbered: boolean } | undefined> {
  try {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    const { id, name, version } = await App.getInfo();
    if (id !== 'tech.diandeng.iot.beta') return;
    if (name === 'Blinker 3.0 内测') return { name, numbered: false };
    const labelVersion = /^点灯 测试(3\.0\.[1-9]\d*)$/.exec(name)?.[1];
    if (labelVersion) return { name, numbered: version === `${labelVersion}-beta` };
  } catch { /* Native metadata is optional. Never delay login or update checks. */ }
}

// Presentation only. A downloaded bundle can differ from the APK, so format
// the actual version supplied by the updater, never substitute the APK label.
export function createVersionLabel() {
  const numbered = signal(false);
  void installedBetaApp().then(app => numbered.set(app?.numbered === true));
  return (version: string): string => numbered() ? version.replace(/^(3\.0\.[1-9]\d*)-beta$/, '测试$1') : version;
}
