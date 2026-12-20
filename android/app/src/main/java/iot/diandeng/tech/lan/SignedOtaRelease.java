package iot.diandeng.tech.lan;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;

/**
 * Offline counterpart of blinker-library/tools/signed-ota.cjs check --require-policy.
 * The caller supplies an independently trusted key and retains exclusive ownership of
 * the exact verified buffers through delivery. Only the board can check its actual
 * MAC, sequence floor, boot state and available staging space.
 */
final class SignedOtaRelease {
    private static final int PREFIX = 54;
    private static final byte[] P256_SPKI = {
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, (byte) 0x86, 0x48, (byte) 0xce, 0x3d, 0x02, 0x01,
        0x06, 0x08, 0x2a, (byte) 0x86, 0x48, (byte) 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04
    };
    private static final String IMAGE = "INVALID_IMAGE";
    private static final String POLICY = "INVALID_POLICY";
    private static final String MANIFEST = "INVALID_MANIFEST";

    final String marker, mac, chip, sha256;
    final long sequence;

    private SignedOtaRelease(String marker, String mac, String chip, String sha256, long sequence) {
        this.marker = marker;
        this.mac = mac;
        this.chip = chip;
        this.sha256 = sha256;
        this.sequence = sequence;
    }

    static SignedOtaRelease verify(byte[] manifest, byte[] image, byte[] trustedSpki) {
        require(manifest != null && manifest.length >= PREFIX + 8 && manifest.length <= PREFIX + 72
                && validMarker(manifest, 0), MANIFEST);
        String marker = new String(manifest, 0, 8, StandardCharsets.US_ASCII);
        ByteBuffer header = ByteBuffer.wrap(manifest);
        long sequence = header.getInt(8) & 0xffffffffL;
        int size = header.getInt(12);
        String mac = hex(manifest, 16, 6);
        require(sequence > 0 && (!marker.equals("S3DT4P01") || sequence < 0xffffffffL)
                && size >= 256 && size <= 0x1000000 && (manifest[16] & 1) == 0
                && !mac.equals("000000000000"), MANIFEST);
        require(image != null && image.length == size, IMAGE);
        verifySignature(manifest, trustedSpki);
        byte[] digest = sha256(image, size);
        require(matches(manifest, 22, digest) && u8(image, 0) == 0xe9
                && image[1] >= 1 && image[1] <= 16, IMAGE);

        // EspUpdate.h recognizes the 8266 eboot entry and first IRAM address.
        boolean eboot = image[6] == 0x10 && image[7] == 0x40 && image[10] == 0x10 && image[11] == 0x40;
        require(eboot || le32(image, 32) == 0xabcd5432, IMAGE);
        String chip = eboot ? "esp8266" : chip32(u8(image, 12) | u8(image, 13) << 8);
        checkLayout(marker, chip, image);
        if (eboot) validate8266(image);
        else validate32(image);
        checkPolicy(image, eboot ? 4096 : 0, marker, sequence, trustedSpki);
        return new SignedOtaRelease(marker, mac, chip, hex(digest, 0, digest.length), sequence);
    }

    private static void verifySignature(byte[] manifest, byte[] spki) {
        require(spki != null && spki.length == 91 && matches(spki, 0, P256_SPKI), "INVALID_SIGNER");
        PublicKey key;
        try {
            key = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(spki));
            require(Arrays.equals(key.getEncoded(), spki), "INVALID_SIGNER");
        } catch (GeneralSecurityException | RuntimeException e) {
            throw new IllegalArgumentException("INVALID_SIGNER");
        }

        // Require a complete, short-form DER sequence even on permissive providers.
        require(manifest[PREFIX] == 0x30 && manifest[PREFIX + 1] == manifest.length - PREFIX - 2,
                "INVALID_SIGNATURE");
        int pos = PREFIX + 2;
        for (int i = 0; i < 2; i++) {
            require(pos + 2 <= manifest.length && manifest[pos++] == 2, "INVALID_SIGNATURE");
            int size = u8(manifest, pos++);
            require(size > 0 && size <= 33 && pos + size <= manifest.length
                    && manifest[pos] >= 0 && (size < 33 || manifest[pos] == 0)
                    && (manifest[pos] != 0 || (size > 1 && manifest[pos + 1] < 0)), "INVALID_SIGNATURE");
            pos += size;
        }
        require(pos == manifest.length, "INVALID_SIGNATURE");
        try {
            Signature verifier = Signature.getInstance("SHA256withECDSA");
            verifier.initVerify(key);
            verifier.update(manifest, 0, PREFIX);
            require(verifier.verify(manifest, PREFIX, manifest.length - PREFIX), "INVALID_SIGNATURE");
        } catch (GeneralSecurityException | RuntimeException e) {
            throw new IllegalArgumentException("INVALID_SIGNATURE");
        }
    }

    private static String chip32(int id) {
        switch (id) {
            case 0: return "esp32";
            case 2: return "esp32s2";
            case 5: return "esp32c3";
            case 9: return "esp32s3";
            case 12: return "esp32c2";
            case 13: return "esp32c6";
            case 16: return "esp32h2";
            case 18: return "esp32p4";
            case 20: return "esp32c61";
            case 23: return "esp32c5";
            case 25: return "esp32h21";
            case 28: return "esp32h4";
            default: throw new IllegalArgumentException(IMAGE);
        }
    }

    private static void checkLayout(String marker, String chip, byte[] image) {
        int flash = u8(image, 3) >>> 4;
        switch (marker) {
            case "S3DT4P01":
            case "BLKS3O01":
            case "S3C16M31":
                require(chip.equals("esp32s3") && flash == 4 && image.length <= 0x300000, POLICY);
                break;
            case "BLKC3O02":
                require(chip.equals("esp32c3") && flash == 2 && image.length <= 0x198000, POLICY);
                break;
            case "B8266A01":
                require(chip.equals("esp8266") && flash == 4 && image.length <= 0x100000, POLICY);
                break;
            // Custom markers are bound to the embedded policy below.
        }
    }

    private static void checkPolicy(byte[] image, int start, String marker, long sequence, byte[] spki) {
        // Blinker Policy: marker[9], alignment, uint32_t LE sequence, SPKI.
        // Skip eboot. Reject a second policy even when its key differs.
        boolean found = false;
        for (int p = start + 16; p <= image.length - P256_SPKI.length; p++) {
            if (image[p] != 0x30 || image[p - 8] != 0 || !matches(image, p, P256_SPKI)
                    || !validMarker(image, p - 16)) continue;
            require(!found && marker.equals(new String(image, p - 16, 8, StandardCharsets.US_ASCII))
                    && (le32(image, p - 4) & 0xffffffffL) == sequence && matches(image, p, spki), POLICY);
            found = true;
        }
        require(found, POLICY);
    }

    private static boolean validMarker(byte[] bytes, int offset) {
        for (int i = offset; i < offset + 8; i++) {
            int c = bytes[i];
            if (!(c >= 'A' && c <= 'Z') && !(c >= '0' && c <= '9')) return false;
        }
        return true;
    }

    private static void validate32(byte[] image) {
        int flash = u8(image, 3) >>> 4;
        require(flash <= 7 && image.length <= (0x100000 << flash)
                && (image[23] == 0 || image[23] == 1), IMAGE);
        int end = image.length - 32 * image[23];
        int pos = 24, sum = 0xef;
        for (int i = 0; i < image[1]; i++) {
            require(pos + 8 <= end, IMAGE);
            boolean alignment = le32(image, pos) == 0 && i > 0 && i + 1 < image[1];
            int size = le32(image, pos + 4);
            pos += 8;
            require((size > 0 || (size == 0 && alignment)) && (i > 0 || size >= 256)
                    && size % 4 == 0 && size <= end - pos, IMAGE);
            int limit = pos + size;
            while (pos < limit) sum ^= u8(image, pos++);
        }
        require((pos | 15) + 1 == end, IMAGE);
        while (pos < end - 1) require(image[pos++] == 0, IMAGE);
        require(u8(image, pos) == sum, IMAGE);
        if (image[23] == 1) require(matches(image, end, sha256(image, end)), IMAGE);
    }

    // Arduino ESP8266 Core 3.1.2 elf2bin uncompressed sketch with a 4 KiB eboot prefix.
    private static final int[] FLASH_KIB = {512, 256, 1024, 2048, 4096, 0, 0, 0, 8192, 16384};
    private enum Region {
        EBOOT(0x4010f000, 0x40110000), DATA(0x3ffe8000, 0x40000000),
        CODE(0x40100000, 0x4010c000), IROM(0x40201010, 0x40300000);
        final int min, max;
        Region(int min, int max) { this.min = min; this.max = max; }
    }

    private static void validate8266(byte[] image) {
        int flash = u8(image, 3) >>> 4, speed = image[3] & 15;
        require(image.length >= 4128 && image.length % 16 == 0 && le32(image, 4112) == image.length
                && u8(image, 2) <= 3 && (speed <= 2 || speed == 15) && flash < FLASH_KIB.length
                && image.length <= FLASH_KIB[flash] * 1024, IMAGE);
        section8266(image, 0, 4096, Region.EBOOT, Region.DATA);
        section8266(image, 4096, image.length, Region.IROM, Region.CODE, Region.CODE, Region.DATA, Region.DATA);
        // CRC-32/MPEG-2, non-reflected, no final XOR. The length and CRC words
        // were filled after both the section checksums and the full-image CRC.
        int crc = 0xffffffff;
        for (int i = 0; i < image.length; i++) {
            crc ^= original8266(image, i) << 24;
            for (int bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
        }
        require(crc == le32(image, 4116), IMAGE);
    }

    private static void section8266(byte[] image, int start, int limit, Region... layout) {
        require(u8(image, start) == 0xe9 && image[start + 1] == layout.length
                && image[start + 2] == image[2] && image[start + 3] == image[3], IMAGE);
        int entry = le32(image, start + 4), pos = start + 8, sum = 0xef;
        boolean executable = false;
        int[] bases = new int[layout.length], ends = new int[layout.length];
        for (int i = 0; i < layout.length; i++) {
            require(pos + 8 <= limit, IMAGE);
            Region region = layout[i];
            int base = le32(image, pos), size = le32(image, pos + 4);
            pos += 8;
            require(size > 0 && size <= limit - pos && base >= region.min && base <= region.max - size, IMAGE);
            if (region == Region.IROM) require(base == region.min && size >= 8, IMAGE);
            bases[i] = base;
            ends[i] = base + size;
            for (int j = 0; j < i; j++) require(base >= ends[j] || ends[i] <= bases[j], IMAGE);
            if ((region == Region.CODE || region == Region.EBOOT) && entry >= base && entry < ends[i]) {
                executable = true;
            }
            int end = pos + size;
            while (pos < end) sum ^= original8266(image, pos++);
        }
        int padded = (pos | 15) + 1;
        require(executable && (start == 0 ? padded + 8 <= limit : padded == limit), IMAGE);
        while (pos < padded - 1) require(image[pos++] == 0, IMAGE);
        require(u8(image, pos++) == sum, IMAGE);
        while (pos < limit) require(u8(image, pos++) == 0xaa, IMAGE);
    }

    private static int original8266(byte[] image, int i) {
        return i >= 4112 && i < 4120 ? 0 : u8(image, i);
    }

    private static int le32(byte[] bytes, int pos) {
        return u8(bytes, pos) | u8(bytes, pos + 1) << 8 | u8(bytes, pos + 2) << 16 | bytes[pos + 3] << 24;
    }

    private static int u8(byte[] bytes, int pos) { return bytes[pos] & 255; }

    private static boolean matches(byte[] bytes, int pos, byte[] expected) {
        if (pos > bytes.length - expected.length) return false;
        for (int i = 0; i < expected.length; i++) if (bytes[pos + i] != expected[i]) return false;
        return true;
    }

    private static byte[] sha256(byte[] bytes, int length) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            digest.update(bytes, 0, length);
            return digest.digest();
        } catch (GeneralSecurityException e) {
            throw new IllegalArgumentException(IMAGE);
        }
    }

    private static String hex(byte[] bytes, int pos, int length) {
        StringBuilder out = new StringBuilder(length * 2);
        for (int i = pos; i < pos + length; i++) {
            int value = u8(bytes, i);
            out.append(Character.forDigit(value >>> 4, 16)).append(Character.forDigit(value & 15, 16));
        }
        return out.toString();
    }

    private static void require(boolean condition, String code) {
        if (!condition) throw new IllegalArgumentException(code);
    }
}
