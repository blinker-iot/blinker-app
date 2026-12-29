import { signal } from '@angular/core';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

// A shared web bundle can run on an old APK. Only the installed Android
// package can identify its own label in the GitHub return chooser.
export async function installedBetaApp(): Promise<{ name: string; numbered: boolean; nativePatch?: number } | undefined> {
  try {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    const { id, name, version, build } = await App.getInfo();
    if (id !== 'tech.diandeng.iot.beta' || typeof name !== 'string') return;
    if (name === 'Blinker 3.0 内测') return { name, numbered: false };
    // Old APKs may still load this bundle and must show their own chooser name.
    const label = /^点灯(?: ?测试)?(3\.0\.([1-9]\d{0,5}))$/.exec(name);
    if (label) {
      const numbered = version === `${label[1]}-beta`;
      const patch = Number(label[2]);
      // Display labels predate build checks. Only expose the installed patch
      // to the startup policy when Gradle's matching versionCode is present.
      const nativePatch = numbered && patch <= 999999 && build === String(3_000_000 + patch)
        ? patch : undefined;
      return { name, numbered, nativePatch };
    }
  } catch { /* Native metadata is optional. Never delay login or update checks. */ }
}

// Presentation only. A downloaded bundle can differ from the APK, so format
// the actual version supplied by the updater, never substitute the APK label.
export function createVersionLabel() {
  const prefix = signal<'测试' | '' | undefined>(undefined);
  void installedBetaApp().then(app => {
    if (app?.numbered) prefix.set(app.name.includes('测试') ? '测试' : '');
  });
  return (version: string): string => {
    const label = prefix();
    return label === undefined ? version : version.replace(/^(3\.0\.[1-9]\d*)-beta$/, label + '$1');
  };
}
