export const wifiBoards = [
  { chip: 'ESP32',    board: 'ESP32 Dev Module',   ble: true },
  { chip: 'ESP32-S3', board: 'ESP32S3 Dev Module', ble: true },
  { chip: 'ESP32-C3', board: 'ESP32C3 Dev Module', ble: true },
  { chip: 'ESP8266',  board: 'NodeMCU 1.0 (ESP-12E Module)', ble: false },
  { chip: 'ESP32-S2', board: 'ESP32S2 Dev Module', ble: false },
  { chip: 'ESP32-C6', board: 'ESP32C6 Dev Module', ble: true },
  { chip: 'ESP32-C5', board: 'ESP32C5 Dev Module', ble: true },
] as const;

export type TestBoard = (typeof wifiBoards)[number];

// An example payload, never an OTA receiver. No device, account or network state is read.
export function networkSketch({ chip, board }: TestBoard): string {
  const is8266 = chip === 'ESP8266';
  const target = is8266 ? 'ESP8266' : 'CONFIG_IDF_TARGET_' + chip.replace('-', '');
  return `// ${chip} | ${board} | Arduino
// Test payload only. This sketch does not receive OTA updates.
#include <${is8266 ? 'ESP8266WiFi' : 'WiFi'}.h>
#ifndef ${target}
#error "Please select a ${chip} board"
#endif

const char* ssid = "YOUR_WIFI_SSID";
const char* password = "YOUR_WIFI_PASSWORD";
const char* version = "test-01";

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, password);
}

void loop() {
  static uint32_t lastLog = 0;
  const uint32_t now = millis();
  if (now - lastLog < 3000) return;
  lastLog = now;
  Serial.print("[${chip}] ");
  Serial.print(version);
  Serial.print(" uptime(s)=");
  Serial.print(now / 1000);
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print(" IP=");
    Serial.print(WiFi.localIP());
    Serial.print(" RSSI=");
    Serial.println(WiFi.RSSI());
  } else {
    Serial.print(" WiFi status=");
    Serial.println(int(WiFi.status()));
  }
}
`;
}
