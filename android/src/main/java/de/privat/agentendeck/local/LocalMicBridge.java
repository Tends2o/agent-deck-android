package de.privat.agentendeck.local;

import android.media.AudioRecord;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.SystemClock;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.util.concurrent.CopyOnWriteArrayList;

final class LocalMicBridge {
    static final int PORT = 4714;
    private static final int SAMPLE_RATE = 16000;
    private Thread acceptThread;
    private AcousticEchoCanceler aec;
    private AudioRecord audioRecord;
    private Thread captureThread;
    private final CopyOnWriteArrayList<Client> clients = new CopyOnWriteArrayList<>();
    private volatile boolean hadClient;
    private volatile long lastDisconnectAt;
    private final Listener listener;
    private NoiseSuppressor ns;
    private volatile boolean running;
    private ServerSocket serverSocket;
    private volatile long startedAt;

    interface Listener {
        void onState(boolean z, int i);
    }

    private static final class Client {
        final OutputStream out;
        final Socket socket;

        Client(Socket socket, OutputStream outputStream) {
            this.socket = socket;
            this.out = outputStream;
        }
    }

    LocalMicBridge(Listener listener) {
        this.listener = listener;
    }

    boolean isRunning() {
        return this.running;
    }

    static boolean isPortOpen() {
        try {
            Socket socket = new Socket();
            try {
                socket.connect(new InetSocketAddress("127.0.0.1", PORT), 80);
                socket.close();
                return true;
            } catch (Throwable th) {
                try {
                    socket.close();
                } catch (Throwable th2) {
                    th.addSuppressed(th2);
                }
                throw th;
            }
        } catch (Throwable th3) {
            return false;
        }
    }

    synchronized boolean ensureStarted() {
        if (this.running) {
            this.startedAt = SystemClock.elapsedRealtime();
            return true;
        }
        if (isPortOpen()) {
            return true;
        }
        try {
            this.serverSocket = new ServerSocket();
            this.serverSocket.setReuseAddress(true);
            this.serverSocket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT), 8);
            this.serverSocket.setSoTimeout(1000);
            this.running = true;
            this.hadClient = false;
            this.startedAt = SystemClock.elapsedRealtime();
            this.lastDisconnectAt = 0L;
            this.acceptThread = new Thread(new Runnable() {
                @Override
                public final void run() {
                    LocalMicBridge.this.acceptLoop();
                }
            }, "DeckMicAccept");
            this.acceptThread.start();
            return true;
        } catch (Throwable th) {
            closeSocketQuietly();
            return isPortOpen();
        }
    }

    private synchronized void ensureCaptureStarted() {
        if (!this.running) return;
        if (this.captureThread != null && this.captureThread.isAlive()) return;
        this.captureThread = new Thread(new Runnable() {
            @Override
            public final void run() {
                LocalMicBridge.this.captureLoop();
            }
        }, "DeckMicCapture");
        this.captureThread.start();
    }

    synchronized void stop() {
        boolean shouldNotify = this.hadClient;
        this.running = false;
        closeSocketQuietly();
        for (Client client : this.clients) {
            try {
                client.socket.close();
            } catch (Exception ignored) {
            }
        }
        this.clients.clear();
        if (this.acceptThread != null) {
            this.acceptThread.interrupt();
            this.acceptThread = null;
        }
        if (this.captureThread != null) {
            this.captureThread.interrupt();
            this.captureThread = null;
        }
        cleanupAudio();
        this.hadClient = false;
        if (shouldNotify) {
            notifyState(false, 0);
        }
    }

    private void closeSocketQuietly() {
        try {
            if (this.serverSocket != null) {
                this.serverSocket.close();
                this.serverSocket = null;
            }
        } catch (Throwable th) {
        }
    }

    private void notifyState(boolean z, int i) {
        if (this.listener != null) {
            this.listener.onState(z, i);
        }
    }

    public void acceptLoop() {
        while (this.running) {
            try {
                ServerSocket serverSocket = this.serverSocket;
                if (serverSocket == null || serverSocket.isClosed()) {
                    return;
                }
                Socket socketAccept;
                try {
                    socketAccept = serverSocket.accept();
                } catch (SocketTimeoutException timeout) {
                    if (!this.hadClient && SystemClock.elapsedRealtime() - this.startedAt >= 8000L) {
                        stop();
                        return;
                    }
                    continue;
                }
                try {
                    socketAccept.setTcpNoDelay(true);
                    this.clients.add(new Client(socketAccept, socketAccept.getOutputStream()));
                    this.hadClient = true;
                    this.lastDisconnectAt = 0L;
                    ensureCaptureStarted();
                    notifyState(true, 1);
                } catch (Throwable th) {
                    try {
                        socketAccept.close();
                    } catch (Throwable ignored) {
                    }
                }
            } catch (Throwable th2) {
                return;
            }
        }
    }

    private boolean openAudio() {
        int iMax = Math.max(AudioRecord.getMinBufferSize(SAMPLE_RATE, 16, 2), 5120);
        int[] iArr = {7, 6, 1};
        for (int i = 0; i < 3; i++) {
            try {
                AudioRecord audioRecord = new AudioRecord(iArr[i], SAMPLE_RATE, 16, 2, iMax);
                if (audioRecord.getState() == 1) {
                    this.audioRecord = audioRecord;
                    int audioSessionId = audioRecord.getAudioSessionId();
                    if (AcousticEchoCanceler.isAvailable()) {
                        try {
                            this.aec = AcousticEchoCanceler.create(audioSessionId);
                            if (this.aec != null) {
                                this.aec.setEnabled(true);
                            }
                        } catch (Throwable th) {
                        }
                    }
                    if (NoiseSuppressor.isAvailable()) {
                        try {
                            this.ns = NoiseSuppressor.create(audioSessionId);
                            if (this.ns != null) {
                                this.ns.setEnabled(true);
                            }
                        } catch (Throwable th2) {
                        }
                    }
                    this.audioRecord.startRecording();
                    return true;
                }
                audioRecord.release();
            } catch (Throwable th3) {
            }
        }
        return false;
    }

    private synchronized void cleanupAudio() {
        try {
            if (this.aec != null) {
                this.aec.release();
                this.aec = null;
            }
        } catch (Throwable th) {
        }
        try {
            if (this.ns != null) {
                this.ns.release();
                this.ns = null;
            }
        } catch (Throwable th2) {
        }
        try {
            if (this.audioRecord != null) {
                if (this.audioRecord.getRecordingState() == 3) {
                    this.audioRecord.stop();
                }
                this.audioRecord.release();
                this.audioRecord = null;
            }
        } catch (Throwable th3) {
        }
    }

    public void captureLoop() {
        byte[] bArr = new byte[640];
        try {
            if (!openAudio()) {
                stop();
                cleanupAudio();
                notifyState(false, 0);
                return;
            }
            long j = 0;
            while (this.running) {
                long jCurrentTimeMillis = SystemClock.elapsedRealtime();
                if (this.clients.isEmpty()) {
                    if (this.hadClient) {
                        if (this.lastDisconnectAt == 0) {
                            this.lastDisconnectAt = jCurrentTimeMillis;
                        }
                        if (jCurrentTimeMillis - this.lastDisconnectAt >= 1500) {
                            stop();
                            cleanupAudio();
                            notifyState(false, 0);
                            return;
                        }
                    } else if (jCurrentTimeMillis - this.startedAt >= 8000) {
                        stop();
                        cleanupAudio();
                        notifyState(false, 0);
                        return;
                    }
                }
                AudioRecord audioRecord = this.audioRecord;
                if (audioRecord == null) {
                    Thread.sleep(25L);
                } else {
                    int i = audioRecord.read(bArr, 0, 640);
                    if (i <= 0) {
                        Thread.sleep(10L);
                    } else if (!this.clients.isEmpty()) {
                        if (jCurrentTimeMillis - j >= 160) {
                            int i2 = 0;
                            int iMax = 0;
                            while (true) {
                                int i3 = i2 + 1;
                                if (i3 >= i) {
                                    break;
                                }
                                iMax = Math.max(iMax, Math.abs((int) ((short) ((bArr[i3] << 8) | (bArr[i2] & 255)))));
                                i2 += 2;
                            }
                            notifyState(true, Math.min(12, (iMax / 1500) + 1));
                            j = jCurrentTimeMillis;
                        }
                        for (Client client : this.clients) {
                            try {
                                client.out.write(bArr, 0, i);
                                client.out.flush();
                            } catch (Throwable th) {
                                this.clients.remove(client);
                                try {
                                    client.socket.close();
                                } catch (Throwable th2) {
                                }
                                if (this.clients.isEmpty()) {
                                    this.lastDisconnectAt = SystemClock.elapsedRealtime();
                                }
                            }
                        }
                    }
                }
            }
            cleanupAudio();
            notifyState(false, 0);
        } catch (InterruptedException e) {
        } catch (Throwable th3) {
        }
    }
}
