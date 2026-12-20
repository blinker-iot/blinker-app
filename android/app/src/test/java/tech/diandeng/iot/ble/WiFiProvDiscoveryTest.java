package tech.diandeng.iot.ble;

import android.bluetooth.le.ScanResult;
import com.wifiprov.capacitor.BleDiscovery;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import org.junit.Test;
import static org.junit.Assert.*;

public class WiFiProvDiscoveryTest {
    private static final class Run {
        final String id;
        final AndroidBleScanner.Listener listener;
        Run(String id, AndroidBleScanner.Listener listener) { this.id = id; this.listener = listener; }
    }
    private static final class FakeScanner implements WiFiProvDiscovery.ScanPort {
        final List<Run> runs = new ArrayList<>();
        final List<Consumer<Boolean>> completions = new ArrayList<>();
        public void start(String id, AndroidBleScanner.Listener listener) {
            runs.add(new Run(id, listener)); listener.started();
        }
        public void stop(String id, Consumer<Boolean> completed) { completions.add(completed); }
        void ended(int run, String error) { runs.get(run).listener.ended(error, 0); }
        void closed(int stop, boolean ok) { completions.get(stop).accept(ok); }
    }
    private static final class Observer implements BleDiscovery.Listener {
        final List<String> ended = new ArrayList<>();
        public void result(ScanResult result) { fail("This lifecycle test must not fabricate a discovery result"); }
        public void ended(String error) { ended.add(error); }
    }

    // Distinct strings stand in for the original, unmodified ScanResult objects.
    private static WiFiProvDiscovery.ScanFrames<String> scan() {
        return new WiFiProvDiscovery.ScanFrames<>("BLINKER_");
    }

    @Test public void completeAdvertisementSurvivesSparseDuplicatesInOneBatch() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertTrue(frames.enqueue("A", "BLINKER_1", true, "complete"));
        assertTrue(frames.enqueue("A", "BLINKER_1", false, "same name"));
        assertTrue(frames.enqueue("A", null, false, "empty record"));
        assertTrue(frames.enqueue("A", null, true, "anonymous services"));
        WiFiProvDiscovery.Frames<String> result = frames.take("A");
        assertEquals("complete", result.named);
        assertSame(result.named, result.services);
        assertNull(frames.take("A"));
        assertFalse(frames.enqueue("A", "BLINKER_1", false, "later sparse"));
        assertNull(frames.take("A"));
        assertTrue(frames.enqueue("A", "BLINKER_1", true, "new complete"));
        assertEquals("new complete", frames.take("A").named);
    }

    @Test public void serviceOnlyPacketNeedsNameProofFromSameAddress() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertFalse(frames.enqueue("A", null, true, "service A"));
        assertNull(frames.take("A"));
        assertTrue(frames.enqueue("B", "BLINKER_1", false, "name B"));
        assertNull(frames.take("B").services);
        assertTrue(frames.enqueue("A", "BLINKER_1", false, "name A"));
        WiFiProvDiscovery.Frames<String> result = frames.take("A");
        assertEquals("name A", result.named);
        assertEquals("service A", result.services);
    }

    @Test public void laterServiceResponseUpgradesNameAcrossBatchesOnlyOnce() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertTrue(frames.enqueue("A", "BLINKER_1", false, "name"));
        assertNull(frames.take("A").services);
        assertTrue(frames.enqueue("A", "", true, "service"));
        WiFiProvDiscovery.Frames<String> result = frames.take("A");
        assertEquals("name", result.named);
        assertEquals("service", result.services);
        assertFalse(frames.enqueue("A", null, true, "another unnamed packet"));
        assertNull(frames.take("A"));
    }

    @Test public void changedNameAlsoInvalidatesAnAlreadyDeliveredAddress() {
        List<String> removed = new ArrayList<>();
        WiFiProvDiscovery.ScanFrames<String> frames = new WiFiProvDiscovery.ScanFrames<>("BLINKER_", removed::add);
        frames.enqueue("A", "BLINKER_one", true, "complete");
        assertNotNull(frames.take("A"));
        frames.enqueue("A", null, false, "empty");
        frames.enqueue("B", "other", true, "other");
        assertTrue(removed.isEmpty());
        frames.enqueue("A", "other", true, "different");
        assertEquals(List.of("A"), removed);
        assertNull(frames.take("A"));
        frames.enqueue("A", "BLINKER_one", false, "named");
        assertNull(frames.take("A").services);
        frames.enqueue("A", "BLINKER_two", true, "new");
        assertEquals(List.of("A", "A"), removed);
        frames.close();
        frames.enqueue("A", "BLINKER_three", true, "late");
        assertEquals(2, removed.size());
    }

    @Test public void changedNameRejectsPriorServiceEvenWithSamePrefix() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertTrue(frames.enqueue("A", "BLINKER_1", true, "complete"));
        assertTrue(frames.enqueue("A", "BLINKER_2", false, "new name"));
        WiFiProvDiscovery.Frames<String> result = frames.take("A");
        assertEquals("new name", result.named);
        assertNull(result.services);
        assertTrue(frames.enqueue("A", "BLINKER_2", true, "complete 2"));
        assertFalse(frames.enqueue("A", "OTHER", true, "different product"));
        assertNull(frames.take("A"));
        assertFalse(frames.enqueue("A", null, true, "other service"));
        assertTrue(frames.enqueue("A", "BLINKER_2", false, "back again"));
        assertNull(frames.take("A").services);
    }

    @Test public void explicitCompletePacketTakesPriorityOverSplitEvidence() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertTrue(frames.enqueue("A", "BLINKER_1", false, "name"));
        assertTrue(frames.enqueue("A", null, true, "response"));
        assertTrue(frames.enqueue("A", "BLINKER_1", true, "complete"));
        WiFiProvDiscovery.Frames<String> result = frames.take("A");
        assertEquals("complete", result.named);
        assertSame(result.named, result.services);
    }

    @Test public void closingDropsQueuedAndUnmatchedPacketsAndRejectsLaterObservations() {
        WiFiProvDiscovery.ScanFrames<String> first = scan();
        first.enqueue("A", null, true, "unmatched");
        first.enqueue("B", "BLINKER_1", true, "queued");
        first.close();
        assertNull(first.take("B"));
        assertFalse(first.enqueue("A", "BLINKER_1", true, "late"));
        WiFiProvDiscovery.ScanFrames<String> next = scan();
        assertTrue(next.enqueue("A", "BLINKER_1", false, "fresh name"));
        assertNull(next.take("A").services);
    }

    @Test public void unmatchedPacketsDoNotStarveConfirmedDevicesOrExceedBound() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        assertFalse(frames.enqueue(null, "BLINKER_1", true, "no address"));
        for (int i = 0; i < 80; i++) assertFalse(frames.enqueue("other" + i, null, true, "unnamed"));
        for (int i = 0; i < 64; i++) assertTrue(frames.enqueue("device" + i, "BLINKER_1", true, "complete"));
        assertFalse(frames.enqueue("overflow", "BLINKER_2", true, "overflow"));
        for (int i = 0; i < 64; i++) assertEquals("complete", frames.take("device" + i).named);
        assertNull(frames.take("overflow"));
    }

    @Test public void unidentifiedResponseNeedsExactlyOneServiceAndCanDisplaceNoise() {
        WiFiProvDiscovery.ScanFrames<String> frames = scan();
        for (int i = 0; i < 64; i++) assertFalse(frames.enqueue("noise" + i, "OTHER", false, "ignored"));
        assertFalse(WiFiProvDiscovery.usableService(null, null));
        assertFalse(WiFiProvDiscovery.usableService("", java.util.Arrays.asList("one", "two")));
        assertFalse(WiFiProvDiscovery.usableService(null, java.util.Collections.singletonList(null)));
        assertTrue(WiFiProvDiscovery.usableService(null, java.util.Collections.singletonList("one")));
        assertFalse(frames.enqueue("A", null, true, "observed service"));
        assertTrue(frames.enqueue("A", "BLINKER_1", false, "name"));
        assertEquals("observed service", frames.take("A").services);
    }

    @Test public void ownerRequestedStopIsNormalAndCompletesAfterNativeClose() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer observer = new Observer(); List<String> closed = new ArrayList<>();
        discovery.start("BLINKER_", observer); discovery.stop(closed::add);
        assertTrue(closed.isEmpty());
        scanner.ended(0, "BLE_SCAN_CANCELLED");
        assertEquals(1, observer.ended.size()); assertNull(observer.ended.get(0));
        assertTrue(closed.isEmpty());
        scanner.closed(0, true); assertEquals(1, closed.size()); assertNull(closed.get(0));
    }

    @Test public void idleStopDoesNotSpendAnotherNativeOperation() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        List<String> closed = new ArrayList<>(); discovery.stop(closed::add);
        assertTrue(scanner.runs.isEmpty()); assertTrue(scanner.completions.isEmpty());
        assertEquals(1, closed.size()); assertNull(closed.get(0));
    }

    @Test public void deadlineStillCompletesNormallyAndAllowsFreshDiscovery() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer observer = new Observer(); discovery.start("BLINKER_", observer);
        scanner.ended(0, "BLE_SCAN_DEADLINE"); assertNull(observer.ended.get(0));
        discovery.start("BLINKER_", new Observer()); assertEquals(2, scanner.runs.size());
    }

    @Test public void unexpectedCancellationAndBackgroundRemainFailures() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer unexpected = new Observer(); discovery.start("BLINKER_", unexpected);
        scanner.ended(0, "BLE_SCAN_CANCELLED"); assertEquals("BLE_SCAN_CANCELLED", unexpected.ended.get(0));
        Observer background = new Observer(); discovery.start("BLINKER_", background); discovery.stop(error -> {});
        scanner.ended(1, "BLE_SCAN_BACKGROUND"); assertEquals("BLE_SCAN_BACKGROUND", background.ended.get(0));
        scanner.closed(0, true);
    }

    @Test public void closeFailureKeepsOwnershipFencedUntilAnExplicitSuccessfulRetry() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer observer = new Observer(); List<String> closed = new ArrayList<>();
        discovery.start("BLINKER_", observer); discovery.stop(closed::add);
        scanner.ended(0, "BLE_SCAN_CLOSE_FAILED"); scanner.closed(0, false);
        assertEquals("BLE_SCAN_CLOSE_FAILED", observer.ended.get(0));
        assertEquals("BLE_SCAN_CLOSE_FAILED", closed.get(0));
        Observer blocked = new Observer(); discovery.start("BLINKER_", blocked);
        assertEquals("BLE_SCAN_BUSY", blocked.ended.get(0)); assertEquals(1, scanner.runs.size());
        discovery.stop(closed::add); scanner.ended(0, "BLE_SCAN_CANCELLED"); scanner.closed(1, true);
        assertNull(observer.ended.get(1)); assertNull(closed.get(1));
        discovery.start("BLINKER_", new Observer()); assertEquals(2, scanner.runs.size());
    }

    @Test public void lateStopCompletionCannotReleaseTheNextOwner() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer first = new Observer(); discovery.start("BLINKER_", first); discovery.stop(error -> {});
        scanner.ended(0, "BLE_SCAN_CANCELLED"); assertNull(first.ended.get(0));
        discovery.start("BLINKER_", new Observer()); scanner.closed(0, true);
        Observer blocked = new Observer(); discovery.start("BLINKER_", blocked);
        assertEquals("BLE_SCAN_BUSY", blocked.ended.get(0)); assertEquals(2, scanner.runs.size());
    }

    @Test public void lateEndedCallbackCannotChangeTheNextOwner() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer first = new Observer(); discovery.start("BLINKER_", first); scanner.ended(0, "BLE_SCAN_DEADLINE");
        discovery.start("BLINKER_", new Observer()); scanner.ended(0, "BLE_SCAN_CANCELLED");
        Observer blocked = new Observer(); discovery.start("BLINKER_", blocked);
        assertEquals("BLE_SCAN_BUSY", blocked.ended.get(0)); assertEquals(1, first.ended.size());
    }

    @Test public void failedStopCompletionDoesNotTurnALaterUnexpectedCancellationIntoSuccess() {
        FakeScanner scanner = new FakeScanner(); WiFiProvDiscovery discovery = new WiFiProvDiscovery(scanner);
        Observer observer = new Observer(); discovery.start("BLINKER_", observer); discovery.stop(error -> {});
        scanner.closed(0, false);
        Observer blocked = new Observer(); discovery.start("BLINKER_", blocked);
        assertEquals("BLE_SCAN_BUSY", blocked.ended.get(0));
        scanner.ended(0, "BLE_SCAN_CANCELLED"); assertEquals("BLE_SCAN_CANCELLED", observer.ended.get(0));
    }
}
