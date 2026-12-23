package tech.diandeng.iot.lan;

import static java.nio.charset.StandardCharsets.US_ASCII;
import static java.util.concurrent.TimeUnit.SECONDS;
import static org.junit.Assert.*;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.SocketFactory;
import org.junit.Test;

public class SignedOtaTransportTest {
    // The private address is asserted at the factory boundary, never dialled.
    private static final byte[] HOST = {(byte) 192, (byte) 168, 42, 37};

    private static byte[] manifest(int size, int imageBytes) {
        byte[] data = new byte[size];
        new Random(42).nextBytes(data);
        ByteBuffer.wrap(data).putInt(12, imageBytes);
        return data;
    }

    private static final class Factory extends SocketFactory {
        final Socket socket;
        volatile int calls;
        Factory(Socket socket) { this.socket = socket; }
        @Override public Socket createSocket() {
            assertEquals(1, ++calls);
            return socket;
        }
        @Override public Socket createSocket(String h, int p) { throw new AssertionError(); }
        @Override public Socket createSocket(String h, int p, InetAddress a, int n) { throw new AssertionError(); }
        @Override public Socket createSocket(InetAddress h, int p) { throw new AssertionError(); }
        @Override public Socket createSocket(InetAddress h, int p, InetAddress a, int n) { throw new AssertionError(); }
    }

    @Test public void oneFrameOverLoopbackWithSplitReplyAndCleanClose() throws Exception {
        byte[] image = new byte[1_655_888];
        new Random(12).nextBytes(image);
        byte[] header = manifest(126, image.length);
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            server.setSoTimeout(3000);
            Factory wifi = new Factory(new Socket(Proxy.NO_PROXY) {
                @Override public void connect(SocketAddress target, int timeout) throws IOException {
                    InetSocketAddress remote = (InetSocketAddress) target;
                    assertFalse(remote.isUnresolved());
                    assertArrayEquals(HOST, remote.getAddress().getAddress());
                    assertEquals(3233, remote.getPort());
                    assertTrue(timeout > 0 && timeout <= 10_000);
                    super.connect(server.getLocalSocketAddress(), timeout);
                }
            });
            FutureTask<String> upload = new FutureTask<>(() -> SignedOtaTransport.send(wifi, HOST, header, image));
            Thread writer = new Thread(upload);
            writer.setDaemon(true);
            writer.start();
            try (Socket device = server.accept()) {
                device.setSoTimeout(3000);
                DataInputStream frame = new DataInputStream(device.getInputStream());
                assertEquals(header.length, frame.readUnsignedByte());
                byte[] received = new byte[header.length];
                frame.readFully(received);
                assertArrayEquals(header, received);
                received = new byte[image.length];
                frame.readFully(received);
                assertArrayEquals(image, received);

                OutputStream reply = device.getOutputStream();
                reply.write("STA".getBytes(US_ASCII));
                reply.flush();
                reply.write("GED\n".getBytes(US_ASCII));
                device.shutdownOutput();
                assertEquals("STAGED", upload.get(3, SECONDS));
                assertEquals(-1, frame.read());
                assertEquals(1, wifi.calls);
                assertTrue(wifi.socket.isClosed());
            } finally {
                upload.cancel(true);
            }
        }
    }

    @Test(timeout = 7000) public void nonReadingTcpPeerCannotKeepTheWriterAlive() throws Exception {
        byte[] image = new byte[4 * 1024 * 1024];
        try (ServerSocket server = new ServerSocket()) {
            server.setReceiveBufferSize(4096);
            server.bind(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 1);
            server.setSoTimeout(3000);
            AtomicReference<Thread> worker = new AtomicReference<>();
            Factory wifi = new Factory(new Socket(Proxy.NO_PROXY) {
                @Override public void connect(SocketAddress target, int timeout) throws IOException {
                    worker.set(Thread.currentThread());
                    setSendBufferSize(4096);
                    super.connect(server.getLocalSocketAddress(), timeout);
                }
            });
            FutureTask<String> upload = new FutureTask<>(() ->
                SignedOtaTransport.send(wifi, HOST, manifest(126, image.length), image, 1000));
            Thread writer = new Thread(upload);
            writer.setDaemon(true);
            writer.start();
            try (Socket device = server.accept()) {
                device.setSoTimeout(2000);
                assertEquals(126, device.getInputStream().read());
                // The remaining image exceeds both buffers. Keep the peer open but
                // never drain the connection or send a reply.
                assertEquals("OUTCOME_UNKNOWN", upload.get(3, SECONDS));
                assertEquals(1, wifi.calls);
                assertTrue(wifi.socket.isClosed());
                worker.get().join(1000);
                assertFalse(worker.get().isAlive());
            } finally {
                upload.cancel(true);
            }
        }
    }

    private static class Peer extends Socket {
        final ByteArrayOutputStream frame = new ByteArrayOutputStream();
        final CountDownLatch closed = new CountDownLatch(1);
        InputStream response = new ByteArrayInputStream("STAGED\n".getBytes(US_ASCII));
        volatile int connections;
        Peer() { super(Proxy.NO_PROXY); }
        @Override public void connect(SocketAddress endpoint, int timeout) throws IOException { connections++; }
        @Override public OutputStream getOutputStream() { return frame; }
        @Override public InputStream getInputStream() { return response; }
        @Override public void close() throws IOException { super.close(); closed.countDown(); }
    }

    private static String send(Peer peer, int budgetMs) {
        Factory wifi = new Factory(peer);
        String result = SignedOtaTransport.send(wifi, HOST, manifest(62, 256), new byte[256], budgetMs);
        assertEquals(1, wifi.calls);
        assertEquals(1, peer.connections);
        assertTrue(peer.isClosed());
        return result;
    }

    @Test public void requireExactlyOneUnambiguousReply() {
        for (String line : new String[] {"STAGED\n", "NOT_STAGED\n", "REJECTED\n", "OUTCOME_UNKNOWN\n",
                "", "STAGED", "\n", "OTHER\n", "STAGED\r\n", "STAGED\nNOT_STAGED\n", "STAGED\n\0",
                "NOT_STAGED\nSTAGED\n", "NOT_STAGED\n\n", "STAGED\nSTAGED\n", "0123456789abcdefSTAGED\n"}) {
            Peer peer = new Peer();
            peer.response = new ByteArrayInputStream(line.getBytes(US_ASCII));
            String expected = line.equals("STAGED\n") ? "STAGED"
                : line.equals("NOT_STAGED\n") ? "NOT_STAGED" : "OUTCOME_UNKNOWN";
            assertEquals(line, expected, send(peer, 2000));
            assertEquals(1 + 62 + 256, peer.frame.size());
        }
    }

    @Test public void invalidDestinationOrSizeDoesNotConsumeWindow() throws Exception {
        try (Peer unused = new Peer()) {
            Factory wifi = new Factory(unused);
            byte[] image = new byte[300], valid = manifest(100, image.length);
            for (byte[] address : new byte[][] {null, new byte[16], {127, 0, 0, 1}, {8, 8, 8, 8},
                    {(byte) 169, (byte) 254, 8, 8}, {(byte) 172, 32, 0, 1}}) {
                assertEquals("NOT_SENT", SignedOtaTransport.send(wifi, address, valid, image));
            }
            for (byte[] data : new byte[][] {null, manifest(61, 300), manifest(127, 300), manifest(100, 301)}) {
                assertEquals("NOT_SENT", SignedOtaTransport.send(wifi, HOST, data, image));
            }
            assertEquals("NOT_SENT", SignedOtaTransport.send(wifi, HOST, manifest(62, 255), new byte[255]));
            assertEquals("NOT_SENT", SignedOtaTransport.send(wifi, HOST, valid, image, 0));
            assertEquals(0, wifi.calls);
        }
    }

    @Test public void distinguishConnectFailureFromPartialWrite() {
        Peer offline = new Peer() {
            @Override public void connect(SocketAddress address, int ms) throws IOException {
                super.connect(address, ms);
                throw new ConnectException();
            }
        };
        assertEquals("NOT_SENT", send(offline, 2000));
        assertEquals(0, offline.frame.size());

        Peer reset = new Peer() {
            @Override public OutputStream getOutputStream() {
                return new OutputStream() {
                    @Override public void write(int b) throws IOException {
                        if (frame.size() == 80) throw new SocketException();
                        frame.write(b);
                    }
                };
            }
        };
        assertEquals("OUTCOME_UNKNOWN", send(reset, 2000));
        assertEquals(80, reset.frame.size());
    }

    // Blocking socket I/O typically ignores Thread.interrupt(). Only close wakes it.
    private static void waitForClose(Peer peer) throws IOException {
        for (;;) {
            try {
                if (!peer.closed.await(4, SECONDS)) throw new IOException("socket still open");
                return;
            } catch (InterruptedException ignored) { }
        }
    }

    @Test(timeout = 4000) public void deadlineClosesBlockedWrite() {
        Peer stalled = new Peer() {
            @Override public OutputStream getOutputStream() {
                Peer peer = this;
                return new OutputStream() {
                    @Override public void write(int b) throws IOException {
                        frame.write(b);
                        waitForClose(peer);
                        throw new SocketException();
                    }
                };
            }
        };
        assertEquals("OUTCOME_UNKNOWN", send(stalled, 500));
        assertEquals(1, stalled.frame.size());
    }

    @Test(timeout = 4000) public void limitAlsoCoversWaitingForEndOfReply() {
        Peer stalled = new Peer();
        stalled.response = new ByteArrayInputStream("STAGED\n".getBytes(US_ASCII)) {
            @Override public int read() {
                int b = super.read();
                if (b == -1) {
                    try { waitForClose(stalled); } catch (IOException e) { throw new AssertionError(e); }
                }
                return b;
            }
        };
        assertEquals("OUTCOME_UNKNOWN", send(stalled, 500));
    }

    @Test(timeout = 4000) public void lateConnectionCannotStartWritingAfterTimeout() throws Exception {
        AtomicReference<Thread> worker = new AtomicReference<>();
        Peer late = new Peer() {
            @Override public void connect(SocketAddress address, int ms) throws IOException {
                super.connect(address, ms);
                worker.set(Thread.currentThread());
                waitForClose(this);
            }
        };
        assertEquals("NOT_SENT", send(late, 500));
        worker.get().join(1000);
        assertFalse(worker.get().isAlive());
        assertEquals(0, late.frame.size());
    }
}
