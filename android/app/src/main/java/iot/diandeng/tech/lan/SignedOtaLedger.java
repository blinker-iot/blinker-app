package iot.diandeng.tech.lan;

import java.io.IOException;
import java.util.UUID;
import java.util.function.Supplier;

// Persist intent before the first possible socket write. Activity recreation,
// process death or an absent ACK must never turn into an automatic second send.
final class SignedOtaLedger {
    interface Store {
        String read() throws IOException;
        void save(String value) throws IOException;
    }
    private static boolean sending;
    private final Store store;

    SignedOtaLedger(Store store) { this.store = store; }

    static final class Entry {
        final String id, mac, marker, sequence, digest, state;

        Entry(String value) throws IOException {
            String[] fields = value.split("/", -1);
            if (fields.length != 6 || !fields[0].matches("[a-f0-9-]{36}") || !fields[1].matches("[a-f0-9]{12}")
                || !fields[2].matches("[A-Z0-9]{8}") || !fields[3].matches("[1-9][0-9]{0,9}")
                || !fields[4].matches("[a-f0-9]{64}") || !fields[5].matches("OUTCOME_UNKNOWN|STAGED"))
                throw new IOException("INVALID_RECEIPT");
            id = fields[0]; mac = fields[1]; marker = fields[2];
            sequence = fields[3]; digest = fields[4]; state = fields[5];
        }
    }

    Entry pending() throws IOException {
        synchronized (SignedOtaLedger.class) {
            String value = store.read();
            return value.isEmpty() ? null : new Entry(value);
        }
    }

    boolean clear(String id) throws IOException {
        synchronized (SignedOtaLedger.class) {
            Entry current = pending();
            if (sending || current == null || !current.id.equals(id)) return false;
            store.save("");
            return true;
        }
    }

    String stage(String mac, String marker, long sequence, String digest, Supplier<String> send) throws IOException {
        String prefix = UUID.randomUUID() + "/" + mac + "/" + marker + "/" + sequence + "/" + digest + "/";
        String started = prefix + "OUTCOME_UNKNOWN";
        synchronized (SignedOtaLedger.class) {
            if (sending || pending() != null) return "PENDING";
            new Entry(started);
            store.save(started);
            sending = true;
        }
        try {
            String outcome = send.get();
            synchronized (SignedOtaLedger.class) {
                if ("STAGED".equals(outcome)) store.save(prefix + outcome);
                else if ("NOT_SENT".equals(outcome) || "NOT_STAGED".equals(outcome) || "NO_WIFI".equals(outcome))
                    store.save("");
                else return "OUTCOME_UNKNOWN";
            }
            return outcome;
        } catch (IOException | RuntimeException failure) {
            return "OUTCOME_UNKNOWN";
        } finally {
            synchronized (SignedOtaLedger.class) { sending = false; }
        }
    }
}
