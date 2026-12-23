import { Capacitor } from '@capacitor/core';

declare const BLINKER_ESP8266_LAB: boolean | undefined;

// The ESP8266 lab firmware does not implement ESP32 Security1. Keep the
// experimental pairing page out of normal builds, including deep links.
export function esp8266LabEnabled(): boolean {
  return typeof BLINKER_ESP8266_LAB !== 'undefined' && BLINKER_ESP8266_LAB === true &&
    Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}
