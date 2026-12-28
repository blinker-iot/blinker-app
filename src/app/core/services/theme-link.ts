import { Injectable, Injector } from '@angular/core';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import type { UiTheme } from '../device-v2/ui-theme';
import { readStoredTheme, type AppTheme } from '../theme/theme';
import { DataService } from './data.service';
import { homeCardStyle, saveHomeCardStyle, type HomeCardStyle } from './home-card-style';
import { ViewService } from './view.service';

export type LinkedDeviceTheme = 'legacy' | UiTheme;

function keyFor(data: DataService): string | undefined {
  if (!data.auth?.accessToken) return;
  const scope = deviceV2AccountCacheScope(data, API.BASE_URL);
  if (scope) return deviceV2AccountStoragePrefix('blinker:theme-link:1:', scope) + getServiceRegion();
}

function isTheme(value: unknown): value is LinkedDeviceTheme {
  return value === 'legacy' || value === 'natural' || value === 'electronic' || value === 'dark';
}

// One account-local override above the per-device settings. A missing entry
// enables linking for the next selection without changing existing panels.
function preference(data: DataService): LinkedDeviceTheme | 'off' | 'on' {
  try {
    const key = keyFor(data);
    if (!key) return 'off';
    const value = localStorage.getItem(key);
    return value === 'off' || isTheme(value) ? value : 'on';
  } catch { return 'off'; }
}

export function linkedDeviceDefault(data: DataService): LinkedDeviceTheme | undefined {
  const value = preference(data);
  return isTheme(value) ? value : undefined;
}

@Injectable({ providedIn: 'root' })
export class ThemeLinkService {
  constructor(private readonly data: DataService, private readonly injector: Injector) {}

  available(): boolean {
    try { return !!keyFor(this.data); } catch { return false; }
  }
  enabled(): boolean { return preference(this.data) !== 'off'; }
  deviceDefault(): LinkedDeviceTheme | undefined { return linkedDeviceDefault(this.data); }

  setEnabled(value: boolean): boolean {
    if (typeof value !== 'boolean' || !this.available()) return false;
    if (value && this.enabled()) return true;
    return this.write(value ? 'on' : 'off');
  }

  // Only explicit user choices call these methods. Reading or restoring a
  // device never writes to the home, console, or individual device settings.
  selectDevice(theme: LinkedDeviceTheme): boolean {
    if (!isTheme(theme) || !this.enabled()) return false;
    return this.applyHome(theme, true);
  }

  selectHome(style: HomeCardStyle, theme: AppTheme): boolean {
    if ((style !== 'modern' && style !== 'classic') || (theme !== 'light' && theme !== 'dark')) return false;
    const choice = style === 'classic' ? 'legacy' : theme === 'dark' ? 'dark' : 'natural';
    return this.saveHome(style, theme, this.enabled() ? choice : undefined);
  }

  // The wizard describes the scope before applying. In independent mode
  // only the home and the sources saved by the wizard are affected.
  applyImport(style: 'legacy' | 'modern'): boolean {
    if (!this.available() || (style !== 'legacy' && style !== 'modern')) return false;
    const theme = style === 'legacy' ? 'legacy' : 'natural';
    return this.applyHome(theme, this.enabled());
  }

  private applyHome(theme: LinkedDeviceTheme, linked: boolean): boolean {
    return this.saveHome(theme === 'legacy' ? 'classic' : 'modern',
      theme === 'legacy' ? undefined : theme === 'natural' ? 'light' : 'dark', linked ? theme : undefined);
  }

  private saveHome(style: HomeCardStyle, theme?: AppTheme, linked?: LinkedDeviceTheme): boolean {
    // Resolve the shell only on an explicit palette change, never when a
    // device page first paints. A failed migration must keep the old home.
    const previousStyle = homeCardStyle();
    const view = theme ? this.injector.get(ViewService) : undefined;
    const previousTheme = view?.theme;
    let saved = saveHomeCardStyle(style);
    if (saved && view && theme && previousTheme !== theme) {
      view.setTheme(theme);
      saved = readStoredTheme() === theme;
    }
    if (saved && (!linked || this.write(linked))) return true;
    if (homeCardStyle() !== previousStyle) saveHomeCardStyle(previousStyle);
    if (view && previousTheme && view.theme !== previousTheme) view.setTheme(previousTheme);
    return false;
  }

  private write(value: LinkedDeviceTheme | 'on' | 'off'): boolean {
    try {
      const key = keyFor(this.data);
      if (!key) return false;
      localStorage.setItem(key, value);
      return localStorage.getItem(key) === value;
    } catch { return false; }
  }
}
