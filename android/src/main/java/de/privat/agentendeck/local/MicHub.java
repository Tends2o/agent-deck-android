package de.privat.agentendeck.local;

import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import android.system.Os;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.json.JSONObject;

/**
 * Mikrofon-Dienst für die Linux-Seite von Agent Deck.
 *
 * <p>Claude Code nimmt über das Programm {@code arecord} auf. Unser {@code arecord} (robust/src/agdeck-mic.c)
 * holt den Ton hier ab: über einen Unix-Socket im privaten App-Ordner, nur für die eigene Benutzerkennung.
 *
 * <p>Die Aufnahme beginnt mit dem Fingertipp ({@link #arm}) in den Arbeitsspeicher. Meldet sich der Rekorder
 * erst später, bekommt er alles seit dem Tipp nachgeliefert – das erste Wort geht nie verloren. Bricht die
 * Verbindung zur Spracherkennung ab, kann derselbe Ton noch einmal abgespielt werden ({@code rewind}).
 * Auf die Festplatte wird nie etwas geschrieben.
 */
final class MicHub {
    /** Rückmeldungen für die Oberfläche; kommen aus Hintergrund-Threads. */
    interface Ui {
        void onMicLevel(float level);

        void onMicState(boolean recording, String purpose);
    }

    private static final int RATE = 16000;
    private static final int BYTES_PER_MS = 32;
    private static final int CHUNK = 20 * BYTES_PER_MS;
    private static final int SEGMENT = 10_000 * BYTES_PER_MS;
    private static final int MAX_BYTES = 11 * 60_000 * BYTES_PER_MS;
    private static final int LEAD_IN = 250 * BYTES_PER_MS;
    private static final long FROZEN_KEEP_MS = 5 * 60_000L;

    private static MicHub instance;

    private final Context context;
    private final File socketFile;
    private final Object lock = new Object();
    private final List<Controller> controllers = new CopyOnWriteArrayList<>();
    private final List<Mark> marks = new ArrayList<>();
    private volatile Ui ui;
    private volatile boolean listening;
    private LocalSocket boundSocket;

    // Laufende Diktat-Aufnahme; alles unter `lock`.
    private String armedId;
    private boolean implicit;
    private boolean capturing;
    private final List<byte[]> segments = new ArrayList<>();
    private int head;
    private int cursor;
    private int lastStart;
    private boolean fresh;
    /** Zählt Leser: Nur der jüngste bekommt Ton. Ein übrig gebliebener Rekorder nähme sonst dem neuen etwas weg. */
    private int reader;
    private int generation;
    private int streams;
    private long frozenAt;

    static synchronized MicHub get(Context context) {
        if (instance == null) {
            instance = new MicHub(context.getApplicationContext());
        }
        return instance;
    }

    private MicHub(Context context) {
        this.context = context;
        this.socketFile = new File(Engine.home(context), ".agent-deck/run/mic.sock");
    }

    void setUi(Ui ui) {
        this.ui = ui;
    }

    boolean hasPermission() {
        return this.context.checkSelfPermission("android.permission.RECORD_AUDIO") == PackageManager.PERMISSION_GRANTED;
    }

    // --- Socket ------------------------------------------------------------------------------------

    /** Beginnt zu lauschen; mehrfacher Aufruf ist harmlos. */
    synchronized void start() {
        if (this.listening) {
            return;
        }
        this.listening = true;
        Thread thread = new Thread(this::acceptLoop, "deck-mic-hub");
        thread.setDaemon(true);
        thread.start();
    }

    private void acceptLoop() {
        long backoff = 500;
        while (this.listening) {
            LocalServerSocket server = null;
            try {
                File dir = this.socketFile.getParentFile();
                if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
                    throw new IOException("Ordner fehlt: " + dir);
                }
                Os.chmod(dir.getPath(), 0700);
                this.socketFile.delete();
                this.boundSocket = new LocalSocket(LocalSocket.SOCKET_STREAM);
                this.boundSocket.bind(new LocalSocketAddress(this.socketFile.getPath(), LocalSocketAddress.Namespace.FILESYSTEM));
                Os.chmod(this.socketFile.getPath(), 0600);
                server = new LocalServerSocket(this.boundSocket.getFileDescriptor());
                backoff = 500;
                while (this.listening) {
                    LocalSocket client = server.accept();
                    if (client.getPeerCredentials().getUid() != Process.myUid()) {
                        client.close();
                        continue;
                    }
                    Thread thread = new Thread(() -> serve(client), "deck-mic-client");
                    thread.setDaemon(true);
                    thread.start();
                }
            } catch (Exception e) {
                SystemClock.sleep(backoff);
                backoff = Math.min(backoff * 2, 15_000);
            } finally {
                try {
                    if (server != null) server.close();
                } catch (IOException ignored) {
                }
                try {
                    if (this.boundSocket != null) this.boundSocket.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream(96);
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') return new String(line.toByteArray(), StandardCharsets.UTF_8);
            if (line.size() > 4096) return null;
            line.write(c);
        }
        return null;
    }

    private void serve(LocalSocket client) {
        try (LocalSocket socket = client) {
            InputStream in = socket.getInputStream();
            String hello = readLine(in);
            if (hello == null) return;
            if (hello.equals("AGMIC1-CTL")) {
                new Controller(socket).loop(in);
                return;
            }
            String[] part = hello.split(" ");
            if (part.length < 5 || !part[0].equals("AGMIC1")) return;
            OutputStream out = socket.getOutputStream();
            int rate = Integer.parseInt(part[1]);
            boolean dictation = part[3].equals("dictation") && rate == RATE;
            boolean probe = part[4].equals("probe");
            if (!part[2].equals("1") || rate < 8000 || rate > 48000) {
                out.write("ERR format\n".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            if (!hasPermission()) {
                out.write("ERR permission\n".getBytes(StandardCharsets.US_ASCII));
                broadcastError("permission");
                return;
            }
            if (probe) {
                // Kurze Funktionsprobe des Rekorders: Stille genügt, das Mikrofon bleibt aus.
                out.write("OK\n".getBytes(StandardCharsets.US_ASCII));
                byte[] silence = new byte[CHUNK];
                for (long end = SystemClock.elapsedRealtime() + 4000; SystemClock.elapsedRealtime() < end; ) {
                    out.write(silence);
                    SystemClock.sleep(20);
                }
                return;
            }
            boolean armed;
            synchronized (this.lock) {
                armed = this.armedId != null;
            }
            if (!armed && !MainActivity.isForeground()) {
                out.write("ERR background\n".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            socket.setSendBufferSize(16384);
            if (dictation) streamDictation(out, armed);
            else streamLive(out, rate);
        } catch (Exception ignored) {
            // Gegenstelle weg – der Normalfall am Ende jeder Aufnahme.
        }
    }

    // --- Diktat: Aufnahme in den Speicher -----------------------------------------------------------

    /** Mikrofon sofort öffnen und aufzeichnen; der Rekorder darf sich später melden. */
    boolean arm(String id) {
        return arm(id, false);
    }

    private boolean arm(String id, boolean implicitArm) {
        if (id == null || !hasPermission()) return false;
        final int gen;
        synchronized (this.lock) {
            if (id.equals(this.armedId)) return true;
            resetLocked();
            this.armedId = id;
            this.implicit = implicitArm;
            this.capturing = true;
            this.fresh = true;
            gen = ++this.generation;
        }
        Thread thread = new Thread(() -> capture(gen), "deck-mic-capture");
        thread.setDaemon(true);
        thread.start();
        broadcast("armed", "on", true, "id", id);
        return true;
    }

    /** Mikrofon aus und den Ton sofort vergessen. */
    void disarm(String id) {
        synchronized (this.lock) {
            if (this.armedId == null || (id != null && !id.equals(this.armedId))) return;
            resetLocked();
        }
        broadcast("armed", "on", false, "id", id == null ? "" : id);
    }

    /** Mikrofon aus, Ton aber noch behalten, bis er abgeholt oder verworfen wird. */
    void freeze(String id) {
        final int gen;
        synchronized (this.lock) {
            if (this.armedId == null || (id != null && !id.equals(this.armedId))) return;
            this.capturing = false;
            this.frozenAt = SystemClock.elapsedRealtime();
            gen = this.generation;
            this.lock.notifyAll();
        }
        Thread thread = new Thread(() -> {
            SystemClock.sleep(FROZEN_KEEP_MS);
            synchronized (this.lock) {
                if (this.generation == gen && !this.capturing) resetLocked();
            }
        }, "deck-mic-expire");
        thread.setDaemon(true);
        thread.start();
    }

    private void resetLocked() {
        this.armedId = null;
        this.implicit = false;
        this.capturing = false;
        this.segments.clear();
        this.marks.clear();
        this.head = 0;
        this.cursor = 0;
        this.lastStart = 0;
        this.fresh = true;
        this.generation++;
        this.lock.notifyAll();
    }

    private void appendLocked(byte[] data, int count) {
        int offset = 0;
        while (count > 0 && this.head < MAX_BYTES) {
            int index = this.head / SEGMENT;
            int inside = this.head % SEGMENT;
            if (index >= this.segments.size()) this.segments.add(new byte[SEGMENT]);
            int n = Math.min(count, SEGMENT - inside);
            System.arraycopy(data, offset, this.segments.get(index), inside, n);
            offset += n;
            count -= n;
            this.head += n;
        }
    }

    private AudioRecord openRecorder(int rate, int... sources) {
        int min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int size = Math.max(min, rate / 5 * 2);
        for (int source : sources) {
            AudioRecord recorder = null;
            try {
                recorder = new AudioRecord(source, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size);
                if (recorder.getState() == AudioRecord.STATE_INITIALIZED) {
                    recorder.startRecording();
                    if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) return recorder;
                }
            } catch (Exception ignored) {
            }
            if (recorder != null) recorder.release();
        }
        return null;
    }

    private static void close(AudioRecord recorder) {
        if (recorder == null) return;
        try {
            recorder.stop();
        } catch (Exception ignored) {
        }
        recorder.release();
    }

    private void capture(int gen) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO);
        AudioRecord recorder = openRecorder(RATE, MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC);
        if (recorder == null) {
            synchronized (this.lock) {
                if (this.generation == gen) this.capturing = false;
                this.lock.notifyAll();
            }
            broadcastError("mic");
            return;
        }
        Ui view = this.ui;
        if (view != null) view.onMicState(true, "dictation");
        Meter meter = new Meter();
        boolean warned = false;
        long started = SystemClock.elapsedRealtime();
        byte[] chunk = new byte[CHUNK];
        try {
            while (true) {
                int n = recorder.read(chunk, 0, chunk.length);
                if (n < 0) {
                    broadcastError("mic");
                    break;
                }
                synchronized (this.lock) {
                    if (this.generation != gen || !this.capturing) break;
                    appendLocked(chunk, n);
                    if (this.head >= MAX_BYTES) this.capturing = false;
                    this.lock.notifyAll();
                }
                meter.add(chunk, n);
                if (!warned && SystemClock.elapsedRealtime() - started > 400 && silenced(recorder)) {
                    warned = true;
                    broadcastError("silenced");
                }
            }
        } finally {
            close(recorder);
            synchronized (this.lock) {
                if (this.generation == gen) this.capturing = false;
                this.lock.notifyAll();
            }
            view = this.ui;
            if (view != null) view.onMicState(false, "dictation");
        }
    }

    /** Hat Android den Ton stummgeschaltet, weil eine andere App das Mikrofon benutzt? */
    private boolean silenced(AudioRecord recorder) {
        if (Build.VERSION.SDK_INT < 29) return false;
        try {
            AudioRecordingConfiguration config = recorder.getActiveRecordingConfiguration();
            return config != null && config.isClientSilenced();
        } catch (Exception e) {
            return false;
        }
    }

    /** Liefert den aufgenommenen Ton ab der Lesemarke und danach laufend weiter. */
    private void streamDictation(OutputStream out, boolean armed) throws IOException {
        if (!armed) arm("ext-" + SystemClock.elapsedRealtime(), true);
        final int gen;
        final int turn;
        boolean lead;
        synchronized (this.lock) {
            if (this.armedId == null) {
                out.write("ERR mic\n".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            gen = this.generation;
            turn = ++this.reader;
            this.lock.notifyAll();
            lead = this.fresh;
            this.fresh = false;
            this.lastStart = this.cursor;
            this.streams++;
        }
        out.write("OK\n".getBytes(StandardCharsets.US_ASCII));
        broadcastStream(true);
        try {
            if (lead) out.write(new byte[LEAD_IN]);
            byte[] chunk = new byte[4096];
            byte[] silence = new byte[CHUNK];
            while (true) {
                int n;
                synchronized (this.lock) {
                    if (this.generation != gen || this.reader != turn) return;
                    if (this.cursor >= this.head && this.capturing) {
                        try {
                            this.lock.wait(250);
                        } catch (InterruptedException e) {
                            return;
                        }
                        if (this.generation != gen || this.reader != turn) return;
                    }
                    n = Math.min(chunk.length, this.head - this.cursor);
                    if (n > 0) {
                        int inside = this.cursor % SEGMENT;
                        n = Math.min(n, SEGMENT - inside);
                        System.arraycopy(this.segments.get(this.cursor / SEGMENT), inside, chunk, 0, n);
                    }
                }
                if (n > 0) {
                    out.write(chunk, 0, n);
                    synchronized (this.lock) {
                        if (this.generation != gen || this.reader != turn) return;
                        this.cursor += n;
                    }
                    settleMarks();
                } else {
                    settleMarks();
                    boolean frozen;
                    synchronized (this.lock) {
                        frozen = !this.capturing;
                    }
                    if (frozen) {
                        // Alles abgeholt: Stille in Echtzeit, bis der Rekorder von sich aus aufhört.
                        out.write(silence);
                        SystemClock.sleep(20);
                    }
                }
            }
        } finally {
            boolean last;
            boolean external;
            synchronized (this.lock) {
                last = --this.streams <= 0;
                external = this.implicit && this.generation == gen;
            }
            if (last) broadcastStream(false);
            if (external && last) disarm(null);
        }
    }

    /** Gespräch in Echtzeit (z. B. Antigravity Live): eigener Rekorder mit Echo-Unterdrückung, nichts wird gepuffert. */
    private void streamLive(OutputStream out, int rate) throws IOException {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO);
        AudioRecord recorder = openRecorder(rate, MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC);
        if (recorder == null) {
            out.write("ERR mic\n".getBytes(StandardCharsets.US_ASCII));
            return;
        }
        AcousticEchoCanceler echo = null;
        NoiseSuppressor noise = null;
        Ui view = this.ui;
        try {
            if (AcousticEchoCanceler.isAvailable()) {
                echo = AcousticEchoCanceler.create(recorder.getAudioSessionId());
                if (echo != null) echo.setEnabled(true);
            }
            if (NoiseSuppressor.isAvailable()) {
                noise = NoiseSuppressor.create(recorder.getAudioSessionId());
                if (noise != null) noise.setEnabled(true);
            }
            out.write("OK\n".getBytes(StandardCharsets.US_ASCII));
            if (view != null) view.onMicState(true, "live");
            Meter meter = new Meter();
            byte[] chunk = new byte[rate / 50 * 2];
            while (true) {
                int n = recorder.read(chunk, 0, chunk.length);
                if (n < 0) return;
                out.write(chunk, 0, n);
                meter.add(chunk, n);
            }
        } finally {
            if (echo != null) echo.release();
            if (noise != null) noise.release();
            close(recorder);
            view = this.ui;
            if (view != null) view.onMicState(false, "live");
        }
    }

    /** Pegel für die Anzeige: Effektivwert in Dezibel, 20-mal je Sekunde, auf 0…1 abgebildet. */
    private final class Meter {
        private double sum;
        private int count;
        private long last;

        void add(byte[] data, int length) {
            for (int i = 0; i + 1 < length; i += 2) {
                int sample = (short) ((data[i] & 255) | (data[i + 1] << 8));
                this.sum += (double) sample * sample;
                this.count++;
            }
            long now = SystemClock.elapsedRealtime();
            if (now - this.last < 50 || this.count == 0) return;
            this.last = now;
            double db = 20 * Math.log10(Math.max(1, Math.sqrt(this.sum / this.count)) / 32768.0);
            this.sum = 0;
            this.count = 0;
            Ui view = MicHub.this.ui;
            if (view != null) view.onMicLevel((float) Math.max(0, Math.min(1, (db + 58) / 46)));
        }
    }

    // --- Steuerverbindung des Servers ------------------------------------------------------------------

    private static final class Mark {
        final Controller owner;
        final int id;
        final int position;

        Mark(Controller owner, int id, int position) {
            this.owner = owner;
            this.id = id;
            this.position = position;
        }
    }

    private void settleMarks() {
        List<Mark> done = null;
        synchronized (this.lock) {
            for (Iterator<Mark> it = this.marks.iterator(); it.hasNext(); ) {
                Mark mark = it.next();
                if (this.cursor < mark.position) continue;
                it.remove();
                if (done == null) done = new ArrayList<>();
                done.add(mark);
            }
        }
        if (done != null) for (Mark mark : done) mark.owner.send("mark", "id", mark.id);
    }

    private void broadcast(String event, Object... pairs) {
        for (Controller controller : this.controllers) controller.send(event, pairs);
    }

    /** Beim Öffnen steht dabei, wie weit der Leser hinter dem Mikrofon liegt – die Erkennung braucht dann etwas länger. */
    private void broadcastStream(boolean on) {
        int lag;
        synchronized (this.lock) {
            lag = (this.head - this.cursor) / BYTES_PER_MS;
        }
        broadcast("stream", "on", on, "purpose", "dictation", "lagMs", on ? lag : 0);
    }

    private void broadcastError(String code) {
        broadcast("error", "code", code);
    }

    private final class Controller {
        private final OutputStream out;

        Controller(LocalSocket socket) throws IOException {
            this.out = socket.getOutputStream();
        }

        void send(String event, Object... pairs) {
            try {
                JSONObject json = new JSONObject().put("ev", event);
                for (int i = 0; i + 1 < pairs.length; i += 2) json.put((String) pairs[i], pairs[i + 1]);
                byte[] line = (json + "\n").getBytes(StandardCharsets.UTF_8);
                synchronized (this.out) {
                    this.out.write(line);
                }
            } catch (Exception ignored) {
            }
        }

        void loop(InputStream in) throws IOException {
            boolean armed;
            boolean stream;
            synchronized (MicHub.this.lock) {
                armed = MicHub.this.armedId != null;
                stream = MicHub.this.streams > 0;
            }
            send("hello", "v", 1, "permission", hasPermission(), "armed", armed, "stream", stream);
            MicHub.this.controllers.add(this);
            try {
                String line;
                while ((line = readLine(in)) != null) command(line);
            } finally {
                MicHub.this.controllers.remove(this);
            }
        }

        private void command(String line) {
            JSONObject msg;
            try {
                msg = new JSONObject(line);
            } catch (Exception e) {
                return;
            }
            String id = msg.optString("id", null);
            switch (msg.optString("cmd")) {
                case "arm":
                    boolean already;
                    synchronized (MicHub.this.lock) {
                        already = id != null && id.equals(MicHub.this.armedId);
                    }
                    if (!already && !MainActivity.isForeground()) send("error", "code", "background");
                    else if (!arm(id)) send("error", "code", "permission");
                    break;
                case "disarm":
                    disarm(id);
                    break;
                case "freeze":
                    freeze(id);
                    break;
                case "rewind":
                    synchronized (MicHub.this.lock) {
                        MicHub.this.cursor = "start".equals(msg.optString("to")) ? 0 : MicHub.this.lastStart;
                        MicHub.this.fresh = MicHub.this.cursor == 0;
                        MicHub.this.reader++;
                        MicHub.this.lock.notifyAll();
                    }
                    break;
                case "mark":
                    synchronized (MicHub.this.lock) {
                        MicHub.this.marks.add(new Mark(this, msg.optInt("id"), MicHub.this.head));
                        MicHub.this.lock.notifyAll();
                    }
                    break;
                default:
                    break;
            }
        }
    }
}
