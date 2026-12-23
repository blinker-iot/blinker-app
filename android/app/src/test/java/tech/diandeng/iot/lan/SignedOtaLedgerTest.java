package tech.diandeng.iot.lan;

import java.io.IOException;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import static org.junit.Assert.*;

public class SignedOtaLedgerTest {
    static final String DEVICE = "02ffeeddccba";
    static final String DIGEST = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    static final class Memory implements SignedOtaLedger.Store {
        String record = "";
        boolean fail;
        public String read() { return record; }
        public void save(String value) throws IOException {
            if (fail) throw new IOException();
            record = value;
        }
    }
    @Test public void receiptPrecedesDispatchSurvivesRecreationAndCannotBeClearedByStaleOwner() throws Exception {
        Memory disk = new Memory();
        SignedOtaLedger a = new SignedOtaLedger(disk);
        AtomicInteger calls = new AtomicInteger();
        assertEquals("STAGED", a.stage(DEVICE, "S3DT4P01", 24, DIGEST, () -> {
            calls.incrementAndGet();
            try {
                SignedOtaLedger b = new SignedOtaLedger(disk);
                assertEquals("OUTCOME_UNKNOWN", b.pending().state);
                assertFalse(b.clear(b.pending().id));
                assertEquals("PENDING", b.stage(DEVICE, "S3DT4P01", 24, DIGEST, () -> {fail();return ""; }));
            } catch (IOException ex) { throw new AssertionError(ex); }
            return "STAGED";
        }));
        SignedOtaLedger c = new SignedOtaLedger(disk);
        SignedOtaLedger.Entry first = c.pending();
        assertEquals("STAGED", first.state);
        assertEquals("24", first.sequence);
        assertEquals(DIGEST, first.digest);
        assertEquals("PENDING", c.stage(DEVICE, "S3DT4P01", 24, DIGEST, () -> {fail();return ""; }));
        assertTrue(c.clear(first.id));
        assertNull(c.pending());
        assertEquals("OUTCOME_UNKNOWN", c.stage(DEVICE, "S3DT4P01", 25, DIGEST, () -> {throw new IllegalStateException();}));
        assertFalse(c.clear(first.id));
        assertEquals("OUTCOME_UNKNOWN", c.pending().state);
        assertEquals(1, calls.get());
    }
    @Test public void failedPersistenceAndMalformedReceiptsStopBeforeConnection() throws Exception {
        Memory disk = new Memory();
        SignedOtaLedger a = new SignedOtaLedger(disk);
        disk.fail = true;
        assertThrows(IOException.class, () -> a.stage(DEVICE, "S3DT4P01", 3, DIGEST, () -> {fail();return "";}));
        disk.record = "partial";
        disk.fail = false;
        assertThrows(IOException.class, () -> a.stage(DEVICE, "S3DT4P01", 3, DIGEST, () -> {fail();return "";}));
        disk.record = "";
        assertEquals("OUTCOME_UNKNOWN", a.stage(DEVICE, "S3DT4P01", 3, DIGEST, () -> {
            disk.fail = true;
            return "STAGED";
        }));
        assertEquals("OUTCOME_UNKNOWN", a.pending().state);
    }
    @Test public void onlyUnambiguousNegativesPermitNewManualChoice() throws Exception {
        Memory disk = new Memory();
        SignedOtaLedger ledger = new SignedOtaLedger(disk);
        for (String s : new String[]{"NO_WIFI", "NOT_SENT", "NOT_STAGED", "STAGED", "REJECTED", "OTHER", null}) {
            String result = ledger.stage(DEVICE, "S3DT4P01", 23, DIGEST, () -> s);
            if ("NO_WIFI".equals(s) || "NOT_SENT".equals(s) || "NOT_STAGED".equals(s)) {
                assertEquals(s, result);
                assertNull(ledger.pending());
            } else {
                assertEquals("STAGED".equals(s) ? s : "OUTCOME_UNKNOWN", result);
                assertTrue(ledger.clear(ledger.pending().id));
            }
        }
    }
}
