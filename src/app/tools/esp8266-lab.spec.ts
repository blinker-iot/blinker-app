import { describe, expect, it, vi, afterEach } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { esp8266LabEnabled } from './esp8266-lab';
import { TOOL_MENU_GROUPS } from './tool-menu.config';
import { routes } from '../app.routes';

describe('ESP8266 experimental tools profile', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('omits the menu and deep link on standard builds even on native Android', () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    expect(esp8266LabEnabled()).toBe(false);
    expect(routes.some(r => r.path === 'tools/esp8266-provision')).toBe(false);
    expect(TOOL_MENU_GROUPS.flatMap(g => g.tools).some(t => t.id === 'esp8266-provision')).toBe(false);
    expect(routes.some(r => r.path === 'tools/esp32-provision')).toBe(true);
  });
});
