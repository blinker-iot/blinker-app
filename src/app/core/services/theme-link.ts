import { Injectable, Injector } from '@angular/core';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import type { UiTheme } from '../device-v2/ui-theme';
import type { LegacyDeviceTheme } from '../model/legacy-import.model';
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

// Single-panel actions (guide and AI) must survive reopening without changing
// the home or the rest of the account. An exception means the opposite layout
// type, not a different palette. The next explicit linked selection replaces
// this one record, including its exceptions, even for the very same palette.
interface LinkPreference {
  theme: LinkedDeviceTheme | 'off' | 'on';
  exceptions?: string[];
}

function parseLink(value: string | null): LinkPreference {
  if (value === 'off' || isTheme(value)) return { theme: value };
  if (value?.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (isTheme(parsed.theme) && Array.isArray(parsed.exceptions)
        && parsed.exceptions.every((item: unknown) => typeof item === 'string')) {
        return { theme: parsed.theme, exceptions: parsed.exceptions };
      }
    } catch { /* An unreadable preference has no active palette. */ }
  }
  return { theme: 'on' };
}

function preference(data: DataService): LinkPreference | undefined {
  try {
    const key = keyFor(data);
    return key ? parseLink(localStorage.getItem(key)) : undefined;
  } catch { return undefined; }
}

// Only an explicit 'off' authorizes an import to replace individual preferences.
export function themeLinkEnabled(data: DataService): boolean | undefined {
  const theme = preference(data)?.theme;
  return theme === undefined ? undefined : theme !== 'off';
}

export function linkedDeviceDefault(data: DataService): LinkedDeviceTheme | undefined {
  const value = preference(data)?.theme;
  return isTheme(value) ? value : undefined;
}

export function linkedPanelMode(data: DataService, panelKey: string): LegacyDeviceTheme | undefined {
  const { theme, exceptions } = preference(data) ?? {};
  if (!isTheme(theme)) return;
  const opposite = exceptions?.includes(panelKey) ?? false;
  return (theme === 'legacy') !== opposite ? 'legacy' : 'modern';
}

function writePanelChoice(key: string, previous: string | null, value: string): boolean {
  if (localStorage.getItem(key) !== previous) return false;
  localStorage.setItem(key, value);
  try {
    return localStorage.getItem(key) === value;
  } catch {
    // The caller rolls the board back on failure. Undo only our own choice,
    // including the exact exception list for a linked palette.
    if (localStorage.getItem(key) === value) {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
    return false;
  }
}

export function savePanelMode(data: DataService, panelKey: string, mode: LegacyDeviceTheme): boolean {
  const key = keyFor(data);
  if (!key) return false;
  const previous = localStorage.getItem(key);
  const { theme, exceptions = [] } = parseLink(previous);
  if (!isTheme(theme)) {
    return writePanelChoice(panelKey, localStorage.getItem(panelKey), mode);
  }
  const opposite = (theme === 'legacy') !== (mode === 'legacy');
  if (exceptions.includes(panelKey) === opposite) return true;
  const next = opposite ? [...exceptions, panelKey] : exceptions.filter(entry => entry !== panelKey);
  const value = next.length ? JSON.stringify({ theme, exceptions: next }) : theme;
  return writePanelChoice(key, previous, value);
}

@Injectable({ providedIn: 'root' })
export class ThemeLinkService {
  constructor(private readonly data: DataService, private readonly injector: Injector) {}

  available(): boolean {
    try { return !!keyFor(this.data); } catch { return false; }
  }
  enabled(): boolean { return themeLinkEnabled(this.data) === true; }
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
    if (style !== 'legacy' && style !== 'modern') return false;
    const linked = themeLinkEnabled(this.data);
    if (linked === undefined) return false;
    const theme = style === 'legacy' ? 'legacy' : 'natural';
    return this.applyHome(theme, linked);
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
