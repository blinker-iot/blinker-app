package tech.diandeng.iot;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import com.wifiprov.capacitor.WiFiProvPlugin;
import tech.diandeng.iot.bc5.BlinkerBc5CheckpointPlugin;
import tech.diandeng.iot.ble.AndroidBleScanner;
import tech.diandeng.iot.ble.BlinkerBleScanPlugin;
import tech.diandeng.iot.ble.WiFiProvDiscovery;
import tech.diandeng.iot.lan.BlinkerLocalWebSocketPlugin;
import tech.diandeng.iot.lan.BlinkerSignedOtaPlugin;
import tech.diandeng.iot.wifiprov.BlinkerWiFiProvAllocationPlugin;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        WiFiProvPlugin.setBleDiscoveryFactory(WiFiProvDiscovery::new);
        registerPlugin(BlinkerBleScanPlugin.class);
        registerPlugin(BlinkerLocalWebSocketPlugin.class);
        registerPlugin(BlinkerSignedOtaPlugin.class);
        registerPlugin(BlinkerMessageAlerts.class);
        registerPlugin(BlinkerDisplayInfo.class);
        registerPlugin(BlinkerStatusBar.class);
        if (BlinkerBc5CheckpointPlugin.enabled(this)) registerPlugin(BlinkerBc5CheckpointPlugin.class);
        if (BlinkerWiFiProvAllocationPlugin.available(this)) registerPlugin(BlinkerWiFiProvAllocationPlugin.class);
        super.onCreate(savedInstanceState);
    }
    @Override public void onResume() { super.onResume(); AndroidBleScanner.get(this).foreground(true); }
    @Override public void onPause() { AndroidBleScanner.get(this).foreground(false); super.onPause(); }
}
