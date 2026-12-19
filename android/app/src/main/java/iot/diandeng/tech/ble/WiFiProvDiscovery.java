package iot.diandeng.tech.ble;

import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.content.Context;
import com.wifiprov.capacitor.BleDiscovery;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

// Only the scan port changes; the WiFiProv SDK still owns Security1 and GATT.
public final class WiFiProvDiscovery implements BleDiscovery {
    interface ScanPort {
        void start(String id, AndroidBleScanner.Listener listener);
        void stop(String id, Consumer<Boolean> completed);
    }
    private final ScanPort scanner;
    private String active;
    private String stopping;
    private ScanFrames<ScanResult> activeFrames;
    public WiFiProvDiscovery(Context context) {
        this(new ScanPort() {
            private final AndroidBleScanner nativeScanner = AndroidBleScanner.get(context);
            public void start(String id, AndroidBleScanner.Listener listener) {
                nativeScanner.start(id, Collections.emptyList(), 10_000, listener);
            }
            public void stop(String id, Consumer<Boolean> completed) { nativeScanner.stop(id, completed); }
        });
    }
    WiFiProvDiscovery(ScanPort scanner) { this.scanner = scanner; }

    static boolean usableService(String name, List<?> services) {
        // The plugin accepts a separate, unnamed packet only if unambiguous.
        return services != null && !services.isEmpty() && services.get(0) != null
            && (services.size() == 1 || (name != null && !name.isEmpty()));
    }

    // Keep the original Android packets. A scan response can carry the local
    // name while the service appears only in the advertisement (or vice versa).
    static final class Frames<T> {
        final String name;
        final T named;
        final T services;
        private boolean pending;
        Frames(String name, T named, T services) {
            this.name = name;
            this.named = named;
            this.services = services;
            pending = named != null;
        }
    }

    static final class ScanFrames<T> {
        private final String prefix;
        private final Consumer<String> invalidated;
        private final LinkedHashMap<String, Frames<T>> devices = new LinkedHashMap<>();
        private boolean closed;
        ScanFrames(String prefix) { this(prefix, address -> {}); }
        ScanFrames(String prefix, Consumer<String> invalidated) {
            this.prefix = prefix;
            this.invalidated = invalidated;
        }

        synchronized boolean enqueue(String address, String name, boolean hasService, T value) {
            if (closed || address == null || address.isEmpty()) return false;
            Frames<T> previous = devices.get(address);
            boolean named = name != null && !name.isEmpty();
            boolean matches = named && name.startsWith(prefix);
            if (!named && !hasService) return previous != null && previous.pending;
            if (named && previous != null && previous.named != null && !name.equals(previous.name)) {
                invalidated.accept(address);
            }

            if (previous == null && devices.size() >= 64) {
                // Unconfirmed packets must not crowd out a matching device.
                if (named && !matches) return false;
                String spare = null;
                for (Map.Entry<String, Frames<T>> entry : devices.entrySet()) {
                    Frames<T> seen = entry.getValue();
                    if (seen.named != null) continue;
                    if (seen.services == null) { spare = entry.getKey(); break; }
                    if (matches && spare == null) spare = entry.getKey();
                }
                if (spare == null) return false;
                devices.remove(spare);
            }

            Frames<T> next;
            if (named && !matches) {
                // A different advertised name invalidates older proof. Do not
                // attribute later unnamed packets from this device to a target.
                next = new Frames<>("", null, null);
            } else if (!named) {
                if (previous != null && (previous.services != null ||
                    (previous.name != null && previous.named == null))) return previous.pending;
                next = new Frames<>(previous == null ? null : previous.name,
                                    previous == null ? null : previous.named, value);
            } else {
                if (previous != null && previous.name != null && !name.equals(previous.name)) previous = null;
                if (!hasService && previous != null && previous.named != null && previous.services == previous.named) {
                    return previous.pending; // Never replace a complete frame with a sparse duplicate.
                }
                T service = previous == null ? null : previous.services;
                next = new Frames<>(name, value, hasService ? value : service);
            }
            devices.put(address, next);
            return next.pending;
        }

        synchronized Frames<T> take(String address) {
            Frames<T> current = devices.get(address);
            if (current == null || !current.pending) return null;
            current.pending = false;
            return current;
        }

        synchronized void close() { closed = true; devices.clear(); }
    }

    public synchronized void start(String prefix, BleDiscovery.Listener listener) {
        if (active != null) { listener.ended("BLE_SCAN_BUSY"); return; }
        String id = UUID.randomUUID().toString(); active = id;
        ScanFrames<ScanResult> frames = activeFrames = new ScanFrames<>(prefix, listener::invalidated);
        scanner.start(id, new AndroidBleScanner.Listener() {
            public void started() {}
            public boolean enqueue(String address, ScanResult value) {
                ScanRecord record = value.getScanRecord();
                String name = record == null ? null : record.getDeviceName();
                boolean hasService = record != null && usableService(name, record.getServiceUuids());
                return frames.enqueue(address, name, hasService, value);
            }
            public void result(ScanResult value) {
                synchronized (WiFiProvDiscovery.this) {
                    if (!id.equals(active)) return;
                    synchronized (frames) {
                        Frames<ScanResult> ready = frames.take(value.getDevice().getAddress());
                        if (ready == null) return;
                        // A later name change must invalidate after this delivery.
                        listener.result(ready.named, ready.services);
                    }
                }
            }
            public void ended(String error, long retryAfterMs) {
                synchronized (WiFiProvDiscovery.this) {
                    if (!id.equals(active)) return;
                    frames.close();
                    boolean expectedCancel = id.equals(stopping) && "BLE_SCAN_CANCELLED".equals(error);
                    stopping = null;
                    if (!"BLE_SCAN_CLOSE_FAILED".equals(error)) active = null;
                    listener.ended("BLE_SCAN_DEADLINE".equals(error) || expectedCancel ? null : error);
                }
            }
        });
    }

    public synchronized void stop(BleDiscovery.Completion completed) {
        String id = active;
        if (id == null) { completed.complete(null); return; }
        activeFrames.close();
        // Only this owner's explicit pending stop makes cancellation expected.
        stopping = id;
        // Completion and any pending createDevice settle only after native stop.
        scanner.stop(id, ok -> {
            synchronized (WiFiProvDiscovery.this) {
                if (id.equals(stopping)) stopping = null;
                if (ok && id.equals(active)) active = null;
            }
            completed.complete(ok ? null : "BLE_SCAN_CLOSE_FAILED");
        });
    }
}
