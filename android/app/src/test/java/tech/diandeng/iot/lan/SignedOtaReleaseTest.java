package tech.diandeng.iot.lan;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import org.junit.Test;
import static org.junit.Assert.*;

public class SignedOtaReleaseTest {
    // Golden vectors generated with blinker-library 0e2d4f45 tools/signed-ota.cjs
    // sign(..., requirePolicy: true) over the non-executable fixtures below.
    // Only the public SPKI and manifests are retained.
    private static final byte[] KEY = bytes(
            "3059301306072a8648ce3d020106082a8648ce3d030107034200045c9ec94a6e4fb10f902dfcc4ad"
            + "28bec89a87714a4ce07e76690eac2960ff2b086ab6e1451ee5a3a7fb0a65380ee4cfe858fd3be7b8"
            + "c2cbd3e25da97962db5e14");
    private static final byte[] S3 = bytes(
            "5333445434503031fffffffe0000023002ffeeddccba0cf46b321e0ab7dd7a0635efbd12ef865cf1"
            + "106cf4a2f86652de77541a66c4653045022100c4c1dcdd26e93cfd5b14a5c311b794b64930fdc658"
            + "08b2e5796010c81e1981020220080716b22f6ecda78791e1c30aa9c7fddceeac2254577ccd0edf00"
            + "42ee54d403");
    private static final byte[] C3 = bytes(
            "424c4b43334f3032ffffffff0000021002ffeeddccba02c4e9717850c898a2319bf2b931989df1cb"
            + "8fb4e771d03bc54726222aaf6b133045022100e3d1ce96a24833baaab0894e8af66e511f8ff3f065"
            + "7c02fc5462725691e0813f0220786a384a188ffb47b65f80b8a2bfcb3e5cd642d03883d748f0cfa2"
            + "3e920c53f0");
    private static final byte[] EBOOT = bytes(
            "42383236364130310000000d0000110002ffeeddccbac63a6a8ef42275ae17dd8df65a8ecc534848"
            + "7f74bbb90d5cdcc5a5c9ea1992943046022100fab6be3ea772321d8e19a154c602a53481b20c448a"
            + "d6a1b2ffb5d1690c7cd901022100c28ed17863302c09e237ae42c878c1280ae860789ad5602dbd2f"
            + "e63476fd39ac");
    private static final String MAC = "02ffeeddccba";

    @Test public void pickerBindsIndependentTrustAndDeviceBeforeSending() throws Exception {
        StringBuilder fingerprint = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(KEY))
            fingerprint.append(String.format("%02x", b & 255));
        String pin = fingerprint.toString();
        byte[] app = app32(9, true, "S3DT4P01", -2, KEY);
        byte[] held;
        try (SignedOtaPackage files = new SignedOtaPackage("192.168.1.30", MAC, pin)) {
            for (byte[] input : new byte[][] {app, S3, KEY}) files.add(new java.io.ByteArrayInputStream(input));
            files.verify();
            assertEquals(MAC, files.release.mac);
            assertArrayEquals(app, held = files.image);
        }
        assertArrayEquals(new byte[app.length], held);
        try (SignedOtaPackage wrong = new SignedOtaPackage("10.0.0.11", "02ffeeddccbb", pin)) {
            for (byte[] input : new byte[][] {KEY, S3, app}) wrong.add(new java.io.ByteArrayInputStream(input));
            assertEquals("WRONG_DEVICE", assertThrows(IllegalArgumentException.class, wrong::verify).getMessage());
        }
        try (SignedOtaPackage wrong = new SignedOtaPackage("10.0.0.11", MAC, pin.replace('a', 'b').replace('c', 'd'))) {
            wrong.add(new java.io.ByteArrayInputStream(KEY));
            assertThrows(IllegalArgumentException.class, () -> wrong.add(new java.io.ByteArrayInputStream(S3)));
        }
        for (String bad : new String[]{"169.254.1.1", "example.org", "192.168.1.03", "8.8.8.8"})
            assertThrows(IllegalArgumentException.class, () -> new SignedOtaPackage(bad, MAC, pin));
    }

    @Test public void deviceLibrarySignedVectorsPreserveUnsignedSequencesAndExactImageBytes() throws Exception {
        check(S3, app32(9, true, "S3DT4P01", -2, KEY), "esp32s3", "S3DT4P01", 4294967294L,
                "0cf46b321e0ab7dd7a0635efbd12ef865cf1106cf4a2f86652de77541a66c465");
        check(C3, app32(5, false, "BLKC3O02", -1, KEY), "esp32c3", "BLKC3O02", 4294967295L,
                "02c4e9717850c898a2319bf2b931989df1cb8fb4e771d03bc54726222aaf6b13");
        check(EBOOT, sketch8266(KEY), "esp8266", "B8266A01", 13,
                "c63a6a8ef42275ae17dd8df65a8ecc5348487f74bbb90d5cdcc5a5c9ea199294");
    }

    private static void check(byte[] manifest, byte[] image, String chip, String marker,
                              long sequence, String sha) {
        byte[] original = image.clone();
        SignedOtaRelease release = SignedOtaRelease.verify(manifest, image, KEY);
        assertEquals(chip, release.chip);
        assertEquals(marker, release.marker);
        assertEquals(MAC, release.mac);
        assertEquals(sequence, release.sequence);
        assertEquals(sha, release.sha256);
        assertArrayEquals(original, image);
    }

    @Test public void filesAreBoundToTrustedP256KeyAndAllSignedBytes() throws Exception {
        byte[] image = app32(9, true, "S3DT4P01", -2, KEY);
        reject("INVALID_SIGNER", S3, image, null);
        reject("INVALID_SIGNER", S3, image, Arrays.copyOf(KEY, 90));
        reject("INVALID_SIGNER", S3, image, flip(KEY, 26));
        reject("INVALID_SIGNATURE", S3, image, pair().getPublic().getEncoded());
        for (int i : new int[]{0, 9, 21, 49, 54, 55, 56, 57, 76, 124}) {
            reject("INVALID_SIGNATURE", flip(S3, i), image, KEY);
        }
        reject("INVALID_SIGNATURE", Arrays.copyOf(S3, 126), image, KEY);
        reject("INVALID_SIGNATURE", Arrays.copyOf(S3, 62), image, KEY);
        reject("INVALID_IMAGE", S3, null, KEY);
        reject("INVALID_IMAGE", S3, flip(image, 501), KEY);
        reject("INVALID_IMAGE", S3, Arrays.copyOf(image, image.length - 1), KEY);
    }

    @Test public void malformedManifestFieldsAreRejectedBeforeReadingImage() throws Exception {
        byte[] image = app32(9, true, "S3DT4P01", -2, KEY);
        reject("INVALID_MANIFEST", null, image, KEY);
        reject("INVALID_MANIFEST", new byte[61], image, KEY);
        reject("INVALID_MANIFEST", Arrays.copyOf(S3, 127), image, KEY);
        reject("INVALID_MANIFEST", flip(S3, 16), image, KEY);
        for (int[] range : new int[][]{{0, 1}, {8, 12}, {12, 16}, {16, 22}}) {
            byte[] bad = S3.clone();
            Arrays.fill(bad, range[0], range[1], (byte) 0);
            reject("INVALID_MANIFEST", bad, image, KEY);
        }
        for (int[] field : new int[][]{{8, -1}, {12, 0x1000001}, {12, 255}, {12, -1}}) {
            byte[] bad = S3.clone();
            ByteBuffer.wrap(bad).putInt(field[0], field[1]);
            reject("INVALID_MANIFEST", bad, image, KEY);
        }
    }

    @Test public void reSignedBytesStillRequireExactlyOneMatchingPolicy() throws Exception {
        KeyPair pair = pair();
        byte[] key = pair.getPublic().getEncoded();
        for (byte[] image : new byte[][]{
                app32(9, true, "BLKS3O01", 12, key), app32(9, true, "S3DT4P01", 11, key),
                app32(9, true, "S3DT4P01", 12, KEY), app32(9, true, null, 12, key)}) {
            rejectSigned("INVALID_POLICY", pair, image, "S3DT4P01", 12);
        }
        byte[] repeated = app32(9, false, "S3DT4P01", 12, key);
        System.arraycopy(repeated, 296, repeated, 404, 107);
        checksum32(repeated);
        rejectSigned("INVALID_POLICY", pair, repeated, "S3DT4P01", 12);
    }

    @Test public void chipAndSlotConstraintsAreIndependentOfSignature() throws Exception {
        KeyPair pair = pair();
        byte[] key = pair.getPublic().getEncoded();
        for (String marker : new String[]{"BLKS3O01", "S3DT4P01", "S3C16M31", "B8266A01"}) {
            rejectSigned("INVALID_POLICY", pair, app32(5, false, marker, 12, key), marker, 12);
        }
        byte[] c3 = app32(5, false, "BLKC3O02", 12, key);
        rejectSigned("INVALID_POLICY", pair, Arrays.copyOf(c3, 0x198001), "BLKC3O02", 12);
        rejectSigned("INVALID_POLICY", pair, app32(9, true, "BLKC3O02", 12, key), "BLKC3O02", 12);
        c3[3] = 0x4f;
        rejectSigned("INVALID_POLICY", pair, c3, "BLKC3O02", 12);
        rejectSigned("INVALID_IMAGE", pair, app32(30, false, "MYBOARD1", 12, key), "MYBOARD1", 12);
        byte[] custom = app32(0, false, "MYBOARD1", 12, key);
        assertEquals("esp32", SignedOtaRelease.verify(signed(pair, custom, "MYBOARD1", 12), custom, key).chip);
    }

    @Test public void signedEsp32StillNeedsValidDescriptorSegmentsPaddingChecksumAndDigest() throws Exception {
        KeyPair pair = pair();
        byte[] image = app32(9, true, "BLKS3O01", 12, pair.getPublic().getEncoded());
        for (int i : new int[]{0, 1, 23, 28, 32, 292, 295, 521, 527, 558}) {
            rejectSigned("INVALID_IMAGE", pair, flip(image, i), "BLKS3O01", 12);
        }
        // Equal flips leave the segment XOR intact. The appended SHA must fail.
        rejectSigned("INVALID_IMAGE", pair, flip(flip(image, 508), 509), "BLKS3O01", 12);
        byte[] overflow = app32(9, false, "BLKS3O01", 12, pair.getPublic().getEncoded());
        ByteBuffer.wrap(overflow).order(ByteOrder.LITTLE_ENDIAN).putInt(292, Integer.MIN_VALUE);
        rejectSigned("INVALID_IMAGE", pair, overflow, "BLKS3O01", 12);
        rejectSigned("INVALID_IMAGE", pair, Arrays.copyOf(image, 256), "BLKS3O01", 12);
    }

    @Test public void signed8266StillNeedsEbootAndApplicationChecksumsCrcAndNonOverlappingCode() throws Exception {
        KeyPair pair = pair();
        byte[] image = sketch8266(pair.getPublic().getEncoded());
        for (int i : new int[]{1, 6, 14, 53, 63, 64, 4096, 4097, 4098, 4102, 4104, 4111, 4121, 4351}) {
            byte[] bad = flip(image, i);
            refreshCrc(bad);
            rejectSigned("INVALID_IMAGE", pair, bad, "B8266A01", 13);
        }
        for (int i : new int[]{4112, 4116}) rejectSigned("INVALID_IMAGE", pair, flip(image, i), "B8266A01", 13);
        rejectSigned("INVALID_IMAGE", pair, flip(flip(image, 4120), 4121), "B8266A01", 13);
        ByteBuffer.wrap(image).order(ByteOrder.LITTLE_ENDIAN).putInt(4280, 0x40100004);
        refreshCrc(image);
        rejectSigned("INVALID_IMAGE", pair, image, "B8266A01", 13);
    }

    private static void reject(String code, byte[] manifest, byte[] image, byte[] key) {
        try {
            SignedOtaRelease.verify(manifest, image, key);
            fail("accepted malformed release");
        } catch (IllegalArgumentException expected) {
            assertEquals(code, expected.getMessage());
        }
    }

    private static void rejectSigned(String code, KeyPair pair, byte[] image, String marker, int sequence)
            throws Exception {
        reject(code, signed(pair, image, marker, sequence), image, pair.getPublic().getEncoded());
    }

    private static KeyPair pair() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    private static byte[] signed(KeyPair pair, byte[] image, String marker, int sequence) throws Exception {
        byte[] header = ByteBuffer.allocate(54).put(marker.getBytes(StandardCharsets.US_ASCII))
                .putInt(sequence).putInt(image.length).put(bytes(MAC))
                .put(MessageDigest.getInstance("SHA-256").digest(image)).array();
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(pair.getPrivate());
        signer.update(header);
        byte[] signature = signer.sign();
        return ByteBuffer.allocate(54 + signature.length).put(header).put(signature).array();
    }

    private static byte[] bytes(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        return out;
    }

    private static byte[] flip(byte[] data, int offset) {
        byte[] copy = data.clone();
        copy[offset] ^= 1;
        return copy;
    }

    private static void policy(ByteBuffer buffer, int pos, String marker, int sequence, byte[] key) {
        buffer.position(pos);
        buffer.put(marker.getBytes(StandardCharsets.US_ASCII)).putInt(0).putInt(sequence).put(key);
    }

    private static byte[] app32(int id, boolean hashed, String marker, int sequence, byte[] key) throws Exception {
        ByteBuffer raw = ByteBuffer.allocate(hashed ? 560 : 528).order(ByteOrder.LITTLE_ENDIAN);
        raw.put((byte) 0xe9).put((byte) 2).put((byte) 2).put((byte) (id == 9 ? 0x4f : 0x2f));
        raw.putShort(12, (short) id).put(23, (byte) (hashed ? 1 : 0));
        raw.putInt(24, 0x3c000020).putInt(28, 256).putInt(32, 0xabcd5432);
        raw.putInt(288, 0x40370000).putInt(292, 224);
        if (marker != null) policy(raw, 296, marker, sequence, key);
        checksum32(raw.array());
        if (hashed) {
            raw.position(528);
            raw.put(MessageDigest.getInstance("SHA-256").digest(Arrays.copyOf(raw.array(), 528)));
        }
        return raw.array();
    }

    private static void checksum32(byte[] image) {
        int sum = 0xef;
        for (int i = 32; i < 288; i++) sum ^= image[i];
        for (int i = 296; i < 520; i++) sum ^= image[i];
        image[527] = (byte) sum;
    }

    private static byte[] sketch8266(byte[] key) {
        ByteBuffer raw = ByteBuffer.allocate(4352).order(ByteOrder.LITTLE_ENDIAN);
        Arrays.fill(raw.array(), 64, 4096, (byte) 0xaa);
        policy(raw, 4128, "B8266A01", 13, key);
        section(raw, 0, 0x4010f000, 0x4010f000, 16, 0x3fff2000, 8);
        section(raw, 4096, 0x40100000, 0x40201010, 144, 0x40100000, 16, 0x40100010, 16,
                0x3ffe8000, 8, 0x3ffe8008, 8);
        refreshCrc(raw.array());
        return raw.array();
    }

    private static void section(ByteBuffer raw, int start, int entry, int... segments) {
        raw.position(start);
        raw.put((byte) 0xe9).put((byte) (segments.length / 2)).put((byte) 3).put((byte) 0x40).putInt(entry);
        int sum = 0xef;
        for (int i = 0; i < segments.length; i += 2) {
            raw.putInt(segments[i]).putInt(segments[i + 1]);
            for (int j = 0; j < segments[i + 1]; j++) sum ^= raw.get();
        }
        raw.put(raw.position() | 15, (byte) sum);
    }

    private static void refreshCrc(byte[] data) {
        Arrays.fill(data, 4112, 4120, (byte) 0);
        int crc = -1;
        for (byte value : data) {
            for (int i = 7; i >= 0; i--) {
                int top = (crc >>> 31) ^ ((value >>> i) & 1);
                crc = (crc << 1) ^ (top == 0 ? 0 : 0x04c11db7);
            }
        }
        ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).putInt(4112, data.length).putInt(4116, crc);
    }
}
