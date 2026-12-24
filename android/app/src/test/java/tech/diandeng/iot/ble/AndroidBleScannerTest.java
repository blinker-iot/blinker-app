package tech.diandeng.iot.ble;

import android.bluetooth.le.ScanResult;
import org.junit.Test;
import static org.junit.Assert.*;

public class AndroidBleScannerTest {
    @Test public void terminalUsesMonotonicElapsedAndPreservesLegacyFields() {
        for (String code : new String[] {"BLE_SCAN_CANCELLED", "BLE_SCAN_DEADLINE", "BLE_SCAN_REGISTRATION_FAILED", "BLE_SCAN_CLOSE_FAILED", "BLE_SCAN_THROTTLED"}) {
            long[] now = {100};
            long[] receipt = {-1, -1, 0};
            AndroidBleScanner.Listener target = new AndroidBleScanner.Listener() {
                public void started() {}
                public void result(ScanResult value) {}
                public void ended(String error, long retry) { fail("Expected timed terminal"); }
                public void ended(String error, long retry, long elapsed) {
                    assertEquals(code, error); receipt[0] = retry; receipt[1] = elapsed; receipt[2]++;
                }
            };
            AndroidBleScanner.Listener timed = AndroidBleScanner.timed(target, () -> now[0]);
            now[0] = 357;
            timed.ended(code, 30000);
            now[0] = 900; timed.ended(code, 0);
            assertArrayEquals(new long[] {30000, 257, 1}, receipt);
        }
    }
    @Test public void legacyListenerStillReceivesTerminalAndElapsedNeverNegative() {
        long[] now = {100}; int[] calls = {0};
        AndroidBleScanner.Listener legacy = new AndroidBleScanner.Listener() {
            public void started() {}
            public void result(ScanResult value) {}
            public void ended(String error, long retry) { assertEquals("BLE_SCAN_BUSY", error); calls[0]++; }
        };
        AndroidBleScanner.Listener timed = AndroidBleScanner.timed(legacy, () -> now[0]);
        now[0] = 99; timed.ended("BLE_SCAN_BUSY", 0);
        assertEquals(1, calls[0]);
    }
}
