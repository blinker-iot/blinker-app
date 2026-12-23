package tech.diandeng.iot.lan;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.net.SocketFactory;

/**
 * One authenticated release, one WiFi-bound connection. The caller verifies and owns
 * the immutable bytes and selects the on-link WiFi network before calling send.
 * A device reply is an unauthenticated staging indication, never proof of boot.
 */
final class SignedOtaTransport {
    private static final int PORT = 3233;
    private static final int MAX_MS = 180_000;
    private static final String UNKNOWN = "OUTCOME_UNKNOWN";
    private static final String NOT_SENT = "NOT_SENT";

    private final long deadline;
    private Socket active;
    private boolean cancelled;
    private boolean connected;

    private SignedOtaTransport(int budgetMs) {
        deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs);
    }

    static String send(SocketFactory factory, byte[] address, byte[] manifest, byte[] image) {
        return send(factory, address, manifest, image, MAX_MS);
    }

    static String send(SocketFactory factory, byte[] address, byte[] manifest, byte[] image, int budgetMs) {
        if (factory == null || address == null || address.length != 4 || budgetMs < 1 || budgetMs > MAX_MS
                || manifest == null || manifest.length < 62 || manifest.length > 126
                || image == null || image.length < 256 || image.length > 0x1000000
                || ByteBuffer.wrap(manifest, 12, 4).getInt() != image.length
                || Thread.currentThread().isInterrupted()) return NOT_SENT;
        return new SignedOtaTransport(budgetMs).run(factory, address, manifest, image);
    }

    private String run(SocketFactory factory, byte[] address, byte[] manifest, byte[] image) {
        FutureTask<String> transfer = new FutureTask<>(() -> {
            InetAddress host = InetAddress.getByAddress(address);
            if (!host.isSiteLocalAddress()) return NOT_SENT;
            // No hostname, implicit connection, fallback network, probe or retry.
            try (Socket socket = factory.createSocket()) {
                synchronized (this) {
                    if (cancelled || socket.isConnected() || deadline - System.nanoTime() <= 0) return NOT_SENT;
                    active = socket;
                }
                socket.connect(new InetSocketAddress(host, PORT), 10_000);
                synchronized (this) {
                    // A late connect must never send after the caller timed out.
                    if (cancelled || deadline - System.nanoTime() <= 0) return NOT_SENT;
                    connected = true;
                }
                OutputStream out = socket.getOutputStream();
                out.write(manifest.length);
                out.write(manifest);
                out.write(image);
                out.flush();
                return receipt(socket.getInputStream());
            }
        });
        try {
            Thread worker = new Thread(transfer, "Blinker-SignedOta");
            worker.setDaemon(true);
            worker.start();
            String result = transfer.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
            if (deadline - System.nanoTime() > 0) return result;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException | TimeoutException | RuntimeException failed) {
            // Only a complete reply proves a definite result after connecting.
        }
        // SO_TIMEOUT only bounds reads. Close the socket from outside the worker
        // to interrupt a blocked write, without leaving an operation to retry.
        Socket socket;
        boolean wasConnected;
        synchronized (this) {
            cancelled = true;
            socket = active;
            wasConnected = connected;
        }
        transfer.cancel(true);
        if (socket != null) {
            try { socket.close(); } catch (IOException | RuntimeException ignored) { }
        }
        return wasConnected ? UNKNOWN : NOT_SENT;
    }

    private static String receipt(InputStream input) throws IOException {
        // MaintenanceWindow sends one LF-terminated line and closes the client.
        // Reject trailing bytes even when a second line arrives in a later packet.
        byte[] line = new byte[16];
        for (int i = 0; i < line.length; i++) {
            int next = input.read();
            if (next < 0) break;
            line[i] = (byte) next;
            if (next == '\n') {
                String reply = new String(line, 0, i + 1, StandardCharsets.US_ASCII);
                // Legacy REJECTED may indicate a boot-slot commit already happened.
                if (!reply.equals("STAGED\n") && !reply.equals("NOT_STAGED\n")) return UNKNOWN;
                if (input.read() != -1) return UNKNOWN;
                return reply.substring(0, i);
            }
        }
        return UNKNOWN;
    }
}
