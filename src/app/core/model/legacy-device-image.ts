import type { LegacyDeviceSnapshot } from './legacy-import.model';

// Original Blinker assets only. An imported filename never becomes a network or file URL.
const icons = new Set([
  'unknown', 'diyarduino', 'arduino-red', 'wifiduino', 'wifiduino-blue', 'esp32',
  'diylinux', 'raspberrypi-blue', 'raspberrypi-zero', 'linux-logo', 'raspberrypi-logo',
  'ownplug', 'ownairdetector', 'plant1', 'plant2', 'plant3', 'fan', 'humidifier',
  'heater', 'hygrothermograph', 'airconditioner', 'warninglight', 'ownbulb', 'ownledstrip',
  'ownlight', 'ownlight2', 'ownlight3', 'ownlight4', 'cat', 'cathouse', 'catfood',
  'dog', 'doghouse', 'dogfood', 'fishtank', 'birdcage', 'station', 'openjumperfeeder',
  'aligenie', 'baiduspeaker',
]);

function bundled(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 96) return;
  const name = value.trim().toLowerCase()
    .replace(/^\/?assets\/img\/devices\/icon\//, '').replace(/\.png$/, '');
  return icons.has(name) ? name : undefined;
}

// Old exports sometimes only contain a display name. A fallback illustration
// is cosmetic and must never participate in device matching or capabilities.
const byName: [RegExp, string][] = [
  [/盆栽|浇花|绿植|花盆|灌溉|plant/i, 'plant1'],
  [/灯带|led strip/i, 'ownledstrip'],
  [/灯泡|bulb/i, 'ownbulb'],
  [/台灯|夜灯|照明|灯光|lamp|light/i, 'ownlight'],
  [/插座|插排|plug/i, 'ownplug'],
  [/风扇|电扇|\bfan\b/i, 'fan'],
  [/空调/, 'airconditioner'],
  [/加湿器/, 'humidifier'],
  [/温湿度|温度计/, 'hygrothermograph'],
  [/鱼缸|水族/, 'fishtank'],
  [/喂食/, 'openjumperfeeder'],
  [/esp32/i, 'esp32'],
];

export function legacyDeviceImage(snapshot: LegacyDeviceSnapshot): string {
  const saved = bundled(snapshot.display?.['image']);
  if (saved) return saved;
  const type = bundled(snapshot.deviceType);
  if (type && type !== 'diyarduino') return type;
  const label = snapshot.displayName.slice(0, 160);
  const match = byName.find(([pattern]) => pattern.test(label));
  return match?.[1] ?? type ?? (snapshot.deviceType === 'diy' ? 'diyarduino' : 'unknown');
}
