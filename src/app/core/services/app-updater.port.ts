import { InjectionToken } from '@angular/core';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';

export interface AppBundle { id: string; version: string; status: string; checksum?: string }
export interface AppLatest {
  version?: string; url?: string; checksum?: string; sessionKey?: string; kind?: 'up_to_date' | 'blocked' | 'failed';
  manifest?: { file_name: string; file_hash: string; download_url: string }[];
  error?: string;
}
/** Existing native API only: no web shim, feed setter, signing or ready acknowledgement. */
export interface AppUpdaterPort {
  current(): Promise<{ bundle: AppBundle; native?: string }>;
  list(options: { raw: true }): Promise<{ bundles: AppBundle[] }>;
  getNextBundle(): Promise<AppBundle | null | undefined>;
  isAutoUpdateEnabled(): Promise<{ enabled: boolean }>;
  triggerUpdateCheck?(): Promise<{ status: 'queued' | 'already_running' | 'unavailable'; queued: boolean }>;
  getLatest(): Promise<AppLatest>;
  download(options: { version: string; url: string; checksum?: string; sessionKey?: string; manifest?: AppLatest['manifest'] }): Promise<AppBundle>;
  next(options: { id: string }): Promise<void>;
  reload(): Promise<void>;
  addListener(name: string, listener: (event: any) => void): Promise<PluginListenerHandle>;
}
export interface AppUpdateHost {
  available(): boolean;
  // Only a host with independent evidence of a configured manual endpoint may opt in.
  // Capgo 8 exposes no updateUrl getter. The shipping profiles use native auto or no feed.
  readonly manualFeedVerified?: boolean;
  readPreference(): boolean | null;
  writePreference(value: boolean): void;
  onActive(listener: (active: boolean) => void): Promise<PluginListenerHandle>;
}
export const APP_UPDATE_PREFERENCE = 'blinker-app-auto-update:v1';
export const APP_UPDATER = new InjectionToken<AppUpdaterPort>('APP_UPDATER', {
  providedIn: 'root', factory: () => registerPlugin<AppUpdaterPort>('CapacitorUpdater'),
});
export const APP_UPDATE_HOST = new InjectionToken<AppUpdateHost>('APP_UPDATE_HOST', {
  providedIn: 'root', factory: () => ({
    available: () => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('CapacitorUpdater'),
    readPreference: () => {
      const value = localStorage.getItem(APP_UPDATE_PREFERENCE);
      if (value === null) return null;
      if (value !== 'on' && value !== 'off') throw new Error('INVALID_UPDATE_PREFERENCE');
      return value === 'on';
    },
    writePreference: value => localStorage.setItem(APP_UPDATE_PREFERENCE, value ? 'on' : 'off'),
    onActive: async listener => {
      let changed = false;
      const handle = await App.addListener('appStateChange', state => { changed = true; listener(state.isActive); });
      try {
        const state = await App.getState();
        if (!changed) listener(state.isActive);
        return handle;
      } catch (error) { await handle.remove(); throw error; }
    },
  }),
});
