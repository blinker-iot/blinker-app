import type { MenuListItem } from '../core/components/menu-list/menu-list';
import { esp8266LabEnabled } from './esp8266-lab';

type ToolMenuItem = MenuListItem & { route: string };

export interface ToolMenuGroup {
  title: string;
  tools: readonly [ToolMenuItem, ...ToolMenuItem[]];
}

export const TOOL_MENU_GROUPS: readonly ToolMenuGroup[] = [
  {
    title: 'TOOLS.GROUP_DEVICE_CONNECTION',
    tools: [
      {
        id: 'esp32-provision',
        icon: 'fa-wifi',
        title: 'TOOLS.ESP32_PROVISION_TITLE',
        description: 'TOOLS.ESP32_PROVISION_DESCRIPTION',
        route: '/tools/esp32-provision',
      },
      ...(esp8266LabEnabled() ? [{
        id: 'esp8266-provision',
        icon: 'fa-wifi',
        title: 'ESP8266 实验配网',
        description: '仅用于带配网码的点灯实验固件',
        route: '/tools/esp8266-provision',
      }] : []),
      {
        id: 'ble-debug',
        icon: 'fa-signal-stream',
        title: 'TOOLS.BLE_DEBUG_TITLE',
        description: 'TOOLS.BLE_DEBUG_DESCRIPTION',
        route: '/tools/ble-debug',
      },
      {
        id: 'lan-discovery',
        icon: 'fa-network-wired',
        title: 'TOOLS.LAN_DISCOVERY_TITLE',
        description: 'TOOLS.LAN_DISCOVERY_DESCRIPTION',
        route: '/tools/lan-discovery',
      },
    ],
  },
  {
    title: 'TOOLS.GROUP_FIRMWARE_UPGRADE',
    tools: [
      {
        id: 'ble-ota',
        icon: 'fa-microchip',
        title: 'BLE OTA',
        description: 'TOOLS.BLE_OTA_DESCRIPTION',
        route: '/tools/ble-ota',
      },
      {
        id: 'wifi-ota',
        icon: 'fa-arrow-up-from-bracket',
        title: 'WiFi OTA',
        description: 'TOOLS.WIFI_OTA_DESCRIPTION',
        route: '/tools/wifi-ota',
      },
    ],
  },
];
