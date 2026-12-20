package iot.diandeng.tech.lan;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;

// One snapshot of the three locally selected files. The trusted fingerprint
// and device identity must come from outside the selected directory.
final class SignedOtaPackage implements AutoCloseable {
    private static final int LIMIT = 16 * 1024 * 1024;
    final String host, mac, pin;
    final byte[] address;
    byte[] manifest, image;
    private byte[] key;
    SignedOtaRelease release;

    SignedOtaPackage(String host, String mac, String pin) {
        address = LocalDestination.address(host);
        if ((address[0] & 255) == 169 || mac == null || !mac.matches("[0-9a-f]{12}")
            || mac.equals("000000000000") || (Integer.parseInt(mac.substring(0, 2), 16) & 1) != 0
            || pin == null || !pin.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("INVALID_TARGET");
        this.host = host;
        this.mac = mac;
        this.pin = pin;
    }

    private static String sha256(byte[] bytes) {
        try {
            StringBuilder out = new StringBuilder(64);
            for (byte b : MessageDigest.getInstance("SHA-256").digest(bytes))
                out.append(Integer.toHexString((b & 255) + 256).substring(1));
            return out.toString();
        } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    // Do not rely on a content provider's file name, MIME type or declared size.
    void add(InputStream stream) throws IOException {
        if (stream == null || release != null) throw new IllegalArgumentException("INVALID_FILES");
        int limit = image == null ? LIMIT : 126;
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] chunk = new byte[16384];
        try {
            for (;;) {
                int n = stream.read(chunk, 0, Math.min(chunk.length, limit + 1 - bytes.size()));
                if (n < 0) break;
                if (n == 0 || bytes.size() + n > limit) throw new IllegalArgumentException("INVALID_FILES");
                bytes.write(chunk, 0, n);
            }
        } finally { Arrays.fill(chunk, (byte) 0); }
        byte[] data = bytes.toByteArray();
        if (data.length == 91 && sha256(data).equals(pin)) {
            if (key != null) throw new IllegalArgumentException("INVALID_FILES");
            key = data;
        } else if (data.length >= 62 && data.length <= 126) {
            if (manifest != null) throw new IllegalArgumentException("INVALID_SIGNER");
            manifest = data;
        } else if (data.length >= 256 && image == null) {
            image = data;
        } else throw new IllegalArgumentException("INVALID_FILES");
    }

    void verify() {
        if (key == null) throw new IllegalArgumentException("INVALID_SIGNER");
        if (image == null || manifest == null) throw new IllegalArgumentException("INVALID_FILES");
        SignedOtaRelease checked = SignedOtaRelease.verify(manifest, image, key);
        if (!mac.equals(checked.mac)) throw new IllegalArgumentException("WRONG_DEVICE");
        release = checked;
    }

    @Override public void close() {
        if (image != null) Arrays.fill(image, (byte) 0);
        image = manifest = key = null;
        release = null;
    }
}
