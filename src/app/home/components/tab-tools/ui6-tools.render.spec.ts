import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { TranslateService, provideTranslateService } from '@ngx-translate/core';
import { TOOL_MENU_GROUPS } from '../../../tools/tool-menu.config';
import { TabToolsComponent } from './tab-tools';

const routes = [
  ['esp32-provision', '/tools/esp32-provision'],
  ['ble-debug', '/tools/ble-debug'],
  ['lan-discovery', '/tools/lan-discovery'],
  ['ble-ota', '/tools/ble-ota'],
  ['wifi-ota', '/tools/wifi-ota'],
] as const;

describe('UI6 tools production template', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function render() {
    const router = { navigate: vi.fn(async () => true) };
    const navigation = { navigateForward: vi.fn(async () => true) };
    await TestBed.configureTestingModule({
      imports: [TabToolsComponent],
      providers: [
        provideIonicAngular({ animated: false }), provideTranslateService(),
        { provide: Router, useValue: router },
        { provide: NavController, useValue: navigation },
      ],
    }).compileComponents();
    const translate = TestBed.inject(TranslateService);
    const labels: Record<string, string> = {
      GROUP_DEVICE_CONNECTION: '设备接入', GROUP_FIRMWARE_UPGRADE: '固件升级',
      ESP32_PROVISION_TITLE: 'ESP32 配网', ESP32_PROVISION_DESCRIPTION: '通过现有配网流程连接设备',
    };
    for (const group of TOOL_MENU_GROUPS) for (const tool of group.tools) {
      for (const value of [tool.title, tool.description]) {
        if (value?.startsWith('TOOLS.')) labels[value.slice(6)] ??= `本地化 ${tool.id}`;
      }
    }
    translate.setTranslation('ui6-tools-test', { NAVIGATION: { TOOLS: '工具' }, TOOLS: labels });
    translate.use('ui6-tools-test');
    const fixture = TestBed.createComponent(TabToolsComponent);
    fixture.autoDetectChanges();
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const rows = Array.from(element.querySelectorAll<HTMLButtonElement>('.menu-row'));
    const allTools = fixture.componentInstance.groups.flatMap(group => group.tools);
    const row = (id: string) => rows[allTools.findIndex(tool => tool.id === id)];
    return { fixture, element, rows, allTools, row, router, navigation };
  }

  it('shows only nonempty groups and available tools without starting one', async () => {
    const h = await render();
    expect(Array.from(h.element.querySelectorAll('.tool-section h2'), node => node.textContent?.trim()))
      .toEqual(['设备接入', '固件升级']);
    expect(h.element.querySelector('ion-header')?.classList).toContain('main-tab-header');
    expect(h.element.querySelector<HTMLElement & { fullscreen: boolean }>('ion-content')?.fullscreen).toBe(true);
    expect(h.element.querySelectorAll('.menu-list--settings')).toHaveLength(2);
    expect(h.rows).toHaveLength(routes.length);
    expect(h.allTools.map(tool => tool.id)).toEqual(routes.map(([id]) => id));
    for (const section of h.element.querySelectorAll('.tool-section')) {
      expect(section.querySelector('.menu-row')).not.toBeNull();
      const id = section.getAttribute('aria-labelledby');
      expect(id).toBeTruthy();
      expect(section.querySelector(`#${id}`)?.tagName).toBe('H2');
    }
    expect(h.router.navigate).not.toHaveBeenCalled();
    expect(h.navigation.navigateForward).not.toHaveBeenCalled();
  });

  it('localizes descriptions and displays a navigation arrow for every visible tool', async () => {
    const h = await render();
    expect(h.element.textContent).not.toContain('TOOLS.');
    expect(h.row('esp32-provision').querySelector('.menu-title')?.textContent).toBe('ESP32 配网');
    expect(h.row('esp32-provision').querySelector('.menu-description')?.textContent).toBe('通过现有配网流程连接设备');
    for (const tool of h.allTools) {
      const row = h.row(tool.id);
      expect(row.querySelector('.menu-icon')?.getAttribute('aria-hidden')).toBe('true');
      expect(Array.from(row.querySelector('.menu-icon i')!.classList).sort()).toEqual(['fa-light', tool.icon!].sort());
      expect(row.disabled).toBe(false);
      expect(row.querySelector('.menu-arrow')).not.toBeNull();
      expect(row.querySelector('.menu-badge')).toBeNull();
      expect(row.classList).not.toContain('menu-row--muted');
    }
  });

  it.each(routes)('keeps %s on the existing tab-history and navigation path', async (id, route) => {
    const h = await render();
    h.row(id).click();
    await h.fixture.whenStable();
    expect(h.router.navigate).toHaveBeenCalledExactlyOnceWith(['/home/tools'], { replaceUrl: true });
    expect(h.navigation.navigateForward).toHaveBeenCalledExactlyOnceWith(route);
    expect(h.router.navigate.mock.invocationCallOrder[0]).toBeLessThan(h.navigation.navigateForward.mock.invocationCallOrder[0]);
  });

  it('ignores a stale selection without a route', async () => {
    const h = await render();
    await h.fixture.componentInstance.openTool({ id: 'mqtt-client', title: 'MQTT' });
    expect(h.router.navigate).not.toHaveBeenCalled();
    expect(h.navigation.navigateForward).not.toHaveBeenCalled();
  });
});
