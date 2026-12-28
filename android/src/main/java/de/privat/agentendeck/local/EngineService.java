package de.privat.agentendeck.local;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.drawable.Icon;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

public class EngineService extends Service {
    static final String CHANNEL = "engine";
    static final String ALERT_CHANNEL = "agent_alerts";
    static final int NOTE_ID = 7;
    private volatile Process server;
    private volatile boolean stopping;
    private Thread supervisor;
    private Thread watcher;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private volatile JSONObject lastOverview;
    private volatile String lastNoteSig = "";
    private volatile int lastEventSeq = -1;
    /** Offene Rückfragen, die gerade als Benachrichtigung zu sehen sind: Kennung der Frage -> Nummer der Nachricht. */
    private final Map<String, Integer> askNotes = new ConcurrentHashMap<>();

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        updateNotificationChannels();
        startForeground(NOTE_ID, note());
        MicHub.get(this).start();
    }

    private void updateNotificationChannels() {
        NotificationManager notificationManager = (NotificationManager) getSystemService(NotificationManager.class);
        if (notificationManager != null) {
            NotificationChannel engineChannel = new NotificationChannel(CHANNEL, DeckStrings.t(this, "ch_engine_name"), NotificationManager.IMPORTANCE_LOW);
            engineChannel.setDescription(DeckStrings.t(this, "ch_engine_desc"));
            engineChannel.setShowBadge(false);
            engineChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notificationManager.createNotificationChannel(engineChannel);

            NotificationChannel alertChannel = new NotificationChannel(ALERT_CHANNEL, DeckStrings.t(this, "ch_alert_name"), NotificationManager.IMPORTANCE_HIGH);
            alertChannel.setDescription(DeckStrings.t(this, "ch_alert_desc"));
            alertChannel.enableVibration(true);
            alertChannel.setVibrationPattern(new long[]{0L, 140L, 80L, 140L});
            alertChannel.setShowBadge(true);
            alertChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notificationManager.createNotificationChannel(alertChannel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int i, int i2) {
        String action = intent == null ? null : intent.getAction();
        String packageName = getPackageName();
        if ((packageName + ".service_wake_lock").equals(action)) {
            acquireLocks();
        } else if ((packageName + ".service_wake_unlock").equals(action)) {
            releaseLocks();
        } else if ((packageName + ".service_stop").equals(action)) {
            shutdown();
            return START_NOT_STICKY;
        } else if ((packageName + ".service_refresh_notify").equals(action)) {
            updateNotificationChannels();
            this.lastNoteSig = "";
            refreshNote();
            return START_STICKY;
        } else if ((packageName + ".service_test_notify").equals(action)) {
            postTestAlert();
            this.lastNoteSig = "";
            refreshNote();
            return START_STICKY;
        } else if ((packageName + ".ask_answer").equals(action)) {
            answerFromNote(intent);
        }
        ensureServer();
        ensureWatcher();
        refreshNote();
        return START_STICKY;
    }

    private synchronized void ensureServer() {
        if (this.supervisor == null || !this.supervisor.isAlive()) {
            this.stopping = false;
            this.supervisor = new Thread(new Runnable() {
                @Override
                public final void run() {
                    EngineService.this.supervise();
                }
            }, "deck-supervisor");
            this.supervisor.setDaemon(true);
            this.supervisor.start();
        }
    }

    private synchronized void ensureWatcher() {
        if (this.watcher == null || !this.watcher.isAlive()) {
            this.watcher = new Thread(new Runnable() {
                @Override
                public final void run() {
                    EngineService.this.watchLoop();
                }
            }, "deck-status-watcher");
            this.watcher.setDaemon(true);
            this.watcher.start();
        }
    }

    public void supervise() {
        long jMin = 1000;
        while (!this.stopping) {
            long jCurrentTimeMillis = System.currentTimeMillis();
            try {
                if (!Engine.isInstalled(this)) {
                    Engine.install(this, null);
                }
                Engine.ensureDirs(this);
                Engine.deployDeck(this);
                Runnable heal = Engine.deployRobust(this);
                if (heal != null) {
                    // Nur wenn der Server ohne die Reparatur nicht laufen kann, muss er auf sie warten.
                    if (Engine.canStartBeforeHeal(this)) new Thread(heal, "deck-heal").start();
                    else heal.run();
                }
                File fileLogFile = Engine.logFile(this);
                fileLogFile.getParentFile().mkdirs();
                if (fileLogFile.length() > 4194304) {
                    fileLogFile.delete();
                }
                ProcessBuilder processBuilderRedirectOutput = new ProcessBuilder(Engine.serverCommand(this)).directory(new File(Engine.home(this))).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.appendTo(fileLogFile));
                Engine.applyEnv(processBuilderRedirectOutput, this);
                this.server = processBuilderRedirectOutput.start();
                appendLog("Deck-Server beendet (Code " + this.server.waitFor() + ")");
            } catch (InterruptedException e) {
                return;
            } catch (Exception e2) {
                appendLog("Startfehler: " + String.valueOf(e2));
            }
            if (!this.stopping) {
                if (System.currentTimeMillis() - jCurrentTimeMillis > 60000) {
                    jMin = 1000;
                }
                try {
                    Thread.sleep(jMin);
                    jMin = Math.min(jMin * 2, 30000L);
                } catch (InterruptedException e3) {
                    return;
                }
            } else {
                return;
            }
        }
    }

    /**
     * Hält eine Anfrage offen, bis sich etwas ändert. Fragen und fertige Agenten melden sich dadurch sofort,
     * und solange nichts passiert, wacht auch niemand auf.
     */
    private void watchLoop() {
        long pause = 2500L;
        String sig = "";
        int failures = 0;
        while (!this.stopping) {
            try {
                Thread.sleep(pause);
            } catch (InterruptedException e) {
                return;
            }
            pause = 15000L;
            try {
                SharedPreferences prefs = MainActivity.migratedPrefs(this);
                boolean lockscreenOn = prefs.getBoolean("lockscreen_status", true);
                boolean popupsOn = prefs.getBoolean("popup_alerts", true);
                if (!lockscreenOn && !popupsOn) {
                    if (this.lastOverview != null) {
                        this.lastOverview = null;
                        this.lastNoteSig = "";
                        refreshNote();
                    }
                    continue;
                }
                String base = prefs.getString("url", BuildConfig.SERVER_URL);
                String endpoint = base + "/api/overview?wait=50&sig=" + sig + (this.lastEventSeq >= 0 ? "&since=" + this.lastEventSeq : "");
                JSONObject ov = fetchJson(endpoint, Engine.token(this), 65000);
                if (ov == null) {
                    pause = Math.min(15000L, 2000L << Math.min(3, failures++));
                    continue;
                }
                failures = 0;
                sig = ov.optString("sig", "");
                this.lastOverview = ov;
                JSONObject counts = ov.optJSONObject("counts");
                boolean busy = counts != null && counts.optInt("working", 0) > 0;
                // Ein arbeitender Agent ändert seine Statuszeile ständig; öfter muss die Anzeige nicht mit.
                // Kennt der Server die offene Anfrage noch nicht (keine sig), wird wie früher gefragt.
                pause = sig.isEmpty() ? (busy ? 5000L : 12000L) : (busy ? 2500L : 700L);

                String note = buildNoteSig(ov, lockscreenOn);
                if (!note.equals(this.lastNoteSig)) {
                    this.lastNoteSig = note;
                    refreshNote();
                    DeckWidget.request(this);
                }

                dropAnsweredNotes(ov.optJSONArray("openAsks"));

                int serverSeq = ov.optInt("eventSeq", 0);
                if (this.lastEventSeq < 0 || serverSeq < this.lastEventSeq) {
                    this.lastEventSeq = serverSeq;
                    continue;
                }
                JSONArray events = ov.optJSONArray("events");
                for (int idx = 0; events != null && idx < events.length(); idx++) {
                    JSONObject evt = events.optJSONObject(idx);
                    if (evt == null) continue;
                    int seq = evt.optInt("seq", 0);
                    if (seq <= this.lastEventSeq) continue;
                    this.lastEventSeq = seq;
                    if (popupsOn && (!MainActivity.isForeground() || evt.optBoolean("test", false))) {
                        postAlertNotification(evt);
                    }
                }
                this.lastEventSeq = Math.max(this.lastEventSeq, serverSeq);
            } catch (Exception e) {
                pause = Math.min(15000L, 2000L << Math.min(3, failures++));
            }
        }
    }

    private static JSONObject fetchJson(String target, String token, int readTimeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(target).openConnection();
        try {
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(readTimeoutMs);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            }
            return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            conn.disconnect();
        }
    }

    private String buildNoteSig(JSONObject ov, boolean lockscreenOn) {
        if (!lockscreenOn || ov == null) return "off:" + (this.wakeLock != null);
        StringBuilder sb = new StringBuilder();
        sb.append(this.wakeLock != null ? "1|" : "0|");
        JSONObject counts = ov.optJSONObject("counts");
        if (counts != null) {
            sb.append(counts.optInt("running")).append(',')
              .append(counts.optInt("working")).append(',')
              .append(counts.optInt("input")).append(',')
              .append(counts.optInt("idle")).append('|');
        }
        JSONArray list = ov.optJSONArray("sessions");
        if (list != null) {
            int max = Math.min(5, list.length());
            for (int i = 0; i < max; i++) {
                JSONObject s = list.optJSONObject(i);
                if (s == null || "ended".equals(s.optString("state"))) continue;
                sb.append(s.optString("id")).append(':')
                  .append(s.optString("state")).append(':')
                  .append(s.optString("status")).append(':')
                  .append(s.optString("detail")).append(';');
            }
        }
        return sb.toString();
    }

    private void postTestAlert() {
        try {
            JSONObject evt = new JSONObject();
            evt.put("sessionId", "");
            evt.put("agent", "antigravity");
            evt.put("agentName", "Antigravity");
            evt.put("title", "Agent Deck Local");
            evt.put("kind", "done");
            evt.put("headline", DeckStrings.t(this, "test_alert_headline"));
            evt.put("detail", DeckStrings.t(this, "test_alert_detail"));
            postAlertNotification(evt);
        } catch (Exception ignored) {
        }
    }

    private void postAlertNotification(JSONObject evt) {
        NotificationManager nm = (NotificationManager) getSystemService(NotificationManager.class);
        if (nm == null) return;
        String sessionId = evt.optString("sessionId", "");
        String agent = evt.optString("agent", "");
        String kind = evt.optString("kind", "done");
        String title = evt.optString("title", "Agent Deck");
        String headline = evt.optString("headline", DeckStrings.t(this, "agent_done_default"));
        String detail = evt.optString("detail", "");

        String prefix = "input".equals(kind) ? "⚠ " : "ended".equals(kind) ? "■ " : "✓ ";
        String noteTitle = headline.startsWith("✓") || headline.startsWith("⚠") || headline.startsWith("■")
                ? headline
                : prefix + headline;
        String summaryLine = detail.isEmpty() ? title : (title + " · " + detail);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        Intent openIntent = new Intent(this, (Class<?>) MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (sessionId.matches("[A-Za-z0-9-]{8,64}")) {
            openIntent.putExtra(DeckWidget.EXTRA_SESSION, sessionId);
        }
        int reqCode = 200 + (Math.abs((sessionId + kind).hashCode()) % 400);
        PendingIntent pi = PendingIntent.getActivity(this, reqCode, openIntent, flags);

        Notification.Builder builder = new Notification.Builder(this, ALERT_CHANNEL)
                .setSmallIcon(android.R.drawable.ic_menu_manage)
                .setContentTitle(noteTitle)
                .setContentText(summaryLine)
                .setStyle(new Notification.BigTextStyle().bigText(summaryLine).setBigContentTitle(noteTitle))
                .setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory("input".equals(kind) ? Notification.CATEGORY_MESSAGE : Notification.CATEGORY_STATUS)
                .setContentIntent(pi)
                .setWhen(System.currentTimeMillis())
                .setShowWhen(true);

        int iconRes = agentIcon(agent);
        if (iconRes != 0) {
            builder.setLargeIcon(Icon.createWithResource(this, iconRes));
        }

        int noteId = sessionId.isEmpty() ? 1999 : (1000 + (Math.abs(sessionId.hashCode()) % 500));
        JSONObject ask = evt.optJSONObject("ask");
        // Eine neue Nachricht derselben Sitzung ersetzt die alte; deren Frage gehört dann nicht mehr dazu.
        this.askNotes.values().remove(noteId);
        if (ask != null && !ask.optString("sig").isEmpty()) {
            this.askNotes.put(ask.optString("sig"), noteId);
            JSONArray actions = ask.optJSONArray("actions");
            for (int i = 0; actions != null && i < Math.min(3, actions.length()); i++) {
                JSONObject one = actions.optJSONObject(i);
                if (one == null || one.optString("id").isEmpty()) continue;
                addNoteAction(builder, one.optString("label"), noteId, sessionId, ask.optString("sig"), one.optString("id"));
            }
        } else if ("done".equals(kind) && !sessionId.isEmpty() && !"shell".equals(agent)) {
            addNoteAction(builder, DeckStrings.t(this, "ask_reply"), noteId, sessionId, "", "reply");
        }
        nm.notify(noteId, builder.build());
    }

    /**
     * Knopf in der Benachrichtigung. Auf einem gesperrten Gerät verlangt Android vorher das Entsperren;
     * ältere Versionen können das nicht, dort gibt es deshalb keinen Knopf.
     */
    private void addNoteAction(Notification.Builder builder, String label, int noteId, String sessionId, String sig, String id) {
        if (Build.VERSION.SDK_INT < 31 || label.isEmpty()) return;
        Intent intent = new Intent(getPackageName() + ".ask_answer").setClass(this, EngineService.class)
                .putExtra("session", sessionId).putExtra("sig", sig).putExtra("id", id).putExtra("note", noteId);
        boolean reply = "reply".equals(id);
        PendingIntent pi = PendingIntent.getService(this, (sessionId + sig + id).hashCode(), intent,
                PendingIntent.FLAG_UPDATE_CURRENT | (reply ? PendingIntent.FLAG_MUTABLE : PendingIntent.FLAG_IMMUTABLE));
        Notification.Action.Builder action = new Notification.Action.Builder((Icon) null, label, pi).setAuthenticationRequired(true);
        if (reply) action.addRemoteInput(new RemoteInput.Builder("text").setLabel(label).build());
        builder.addAction(action.build());
    }

    private void answerFromNote(Intent intent) {
        String sessionId = String.valueOf(intent.getStringExtra("session"));
        String sig = intent.getStringExtra("sig");
        String id = String.valueOf(intent.getStringExtra("id"));
        int noteId = intent.getIntExtra("note", 0);
        if (!sessionId.matches("[A-Za-z0-9-]{8,64}") || noteId == 0) return;
        Bundle typed = RemoteInput.getResultsFromIntent(intent);
        CharSequence text = typed == null ? null : typed.getCharSequence("text");
        boolean reply = "reply".equals(id);
        if (reply && (text == null || text.toString().trim().isEmpty())) return;
        new Thread(() -> {
            int code = 0;
            try {
                JSONObject body = new JSONObject();
                if (reply) body.put("text", text.toString().trim()).put("clientMsgId", java.util.UUID.randomUUID().toString());
                else body.put("sig", sig).put("action", id);
                String base = MainActivity.migratedPrefs(this).getString("url", BuildConfig.SERVER_URL);
                code = postJson(base + "/api/sessions/" + sessionId + (reply ? "/prompt" : "/answer"), Engine.token(this), body);
            } catch (Exception e) {
                appendLog("Antwort aus der Benachrichtigung: " + e);
            }
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (code >= 200 && code < 300) {
                if (sig != null) this.askNotes.remove(sig);
                nm.cancel(noteId);
            } else {
                // Nie so tun, als wäre die Antwort angekommen.
                noteResult(noteId, sessionId, code == 409 && !reply ? "ask_answered" : "ask_open");
            }
        }, "deck-answer").start();
    }

    private void noteResult(int noteId, String sessionId, String textKey) {
        Intent open = new Intent(this, MainActivity.class).putExtra(DeckWidget.EXTRA_SESSION, sessionId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        getSystemService(NotificationManager.class).notify(noteId, new Notification.Builder(this, ALERT_CHANNEL)
                .setSmallIcon(android.R.drawable.ic_menu_manage)
                .setContentTitle(DeckStrings.t(this, textKey))
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(this, 900 + noteId, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
                .build());
    }

    /** Im Terminal oder in der App schon beantwortet: Die Nachricht hat sich erledigt. */
    private void dropAnsweredNotes(JSONArray open) {
        if (open == null || this.askNotes.isEmpty()) return;
        java.util.HashSet<String> still = new java.util.HashSet<>();
        for (int i = 0; i < open.length(); i++) still.add(open.optString(i));
        NotificationManager nm = getSystemService(NotificationManager.class);
        for (Iterator<Map.Entry<String, Integer>> it = this.askNotes.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, Integer> e = it.next();
            if (still.contains(e.getKey())) continue;
            it.remove();
            nm.cancel(e.getValue());
        }
    }

    private static int postJson(String target, String token, JSONObject body) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(target).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(20000);
            conn.setInstanceFollowRedirects(false);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            return conn.getResponseCode();
        } finally {
            conn.disconnect();
        }
    }

    private static int agentIcon(String agent) {
        switch (agent == null ? "" : agent) {
            case "claude":      return R.drawable.agent_claude;
            case "codex":       return R.drawable.agent_codex;
            case "grok":        return R.drawable.agent_grok;
            case "antigravity": return R.drawable.agent_antigravity;
            case "opencode":    return R.drawable.agent_opencode;
            case "hermes":      return R.drawable.agent_hermes;
            case "local":       return R.drawable.agent_local;
            case "shell":       return R.drawable.agent_shell;
            default:            return 0;
        }
    }

    private void appendLog(String str) {
        try {
            FileOutputStream fileOutputStream = new FileOutputStream(Engine.logFile(this), true);
            try {
                fileOutputStream.write(("[engine] " + str + "\n").getBytes(StandardCharsets.UTF_8));
                fileOutputStream.close();
            } catch (Throwable th) {
                try {
                    fileOutputStream.close();
                } catch (Throwable th2) {
                    th.addSuppressed(th2);
                }
                throw th;
            }
        } catch (IOException e) {
        }
    }

    private void shutdown() {
        this.stopping = true;
        if (this.watcher != null) {
            this.watcher.interrupt();
        }
        new Thread(() -> {
            Process process = this.server;
            if (process != null) {
                process.destroy();
            }
            // Nur die eigenen tmux-Server. „default“ gehört dem Nutzer und bleibt laufen.
            for (String socket : new String[]{"agentendeck", "agentendeck-voice", "deck"}) {
                try {
                    ProcessBuilder processBuilder = new ProcessBuilder(Engine.prefix(this) + "/bin/tmux", "-L", socket, "kill-server");
                    Engine.applyEnv(processBuilder, this);
                    Process tmux = processBuilder.start();
                    if (!tmux.waitFor(2, TimeUnit.SECONDS)) tmux.destroyForcibly();
                } catch (Exception ignored) {
                }
            }
            new Handler(Looper.getMainLooper()).post(() -> {
                releaseLocks();
                stopForeground(true);
                stopSelf();
            });
        }, "deck-shutdown").start();
    }

    @Override
    public void onDestroy() {
        this.stopping = true;
        if (this.watcher != null) {
            this.watcher.interrupt();
        }
        Process process = this.server;
        if (process != null) {
            process.destroy();
        }
        releaseLocks();
        super.onDestroy();
    }

    private void acquireLocks() {
        if (this.wakeLock == null) {
            this.wakeLock = ((PowerManager) getSystemService("power")).newWakeLock(1, "agentdeck:engine");
            this.wakeLock.acquire();
            WifiManager wifiManager = (WifiManager) getApplicationContext().getSystemService("wifi");
            if (wifiManager != null) {
                this.wifiLock = wifiManager.createWifiLock(3, "agentdeck:engine");
                this.wifiLock.acquire();
            }
        }
    }

    private void releaseLocks() {
        if (this.wakeLock != null && this.wakeLock.isHeld()) {
            this.wakeLock.release();
        }
        if (this.wifiLock != null && this.wifiLock.isHeld()) {
            this.wifiLock.release();
        }
        this.wakeLock = null;
        this.wifiLock = null;
    }

    private void refreshNote() {
        NotificationManager notificationManager = (NotificationManager) getSystemService(NotificationManager.class);
        if (notificationManager != null) {
            notificationManager.notify(NOTE_ID, note());
        }
    }

    private Notification note() {
        String packageName = getPackageName();
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent openIntent = new Intent(this, (Class<?>) MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        Intent serviceIntent = new Intent().setClassName(this, getClass().getName());
        boolean awake = this.wakeLock != null;

        boolean lockscreenOn = true;
        try {
            lockscreenOn = MainActivity.migratedPrefs(this).getBoolean("lockscreen_status", true);
        } catch (Exception ignored) {
        }

        String title = DeckStrings.t(this, "svc_running");
        String text = DeckStrings.t(this, awake ? "svc_awake_text" : "svc_active_text");
        Notification.InboxStyle inbox = null;
        int largeIconRes = 0;

        JSONObject ov = lockscreenOn ? this.lastOverview : null;
        if (ov != null) {
            JSONObject counts = ov.optJSONObject("counts");
            int running = counts != null ? counts.optInt("running", 0) : 0;
            int working = counts != null ? counts.optInt("working", 0) : 0;
            int input = counts != null ? counts.optInt("input", 0) : 0;
            int idle = counts != null ? counts.optInt("idle", 0) : 0;

            if (running > 0) {
                StringBuilder titleBuf = new StringBuilder("Agent Deck");
                if (input > 0) titleBuf.append(" · ").append(input == 1 ? DeckStrings.t(this, "svc_question_one") : DeckStrings.t(this, "svc_question_many", input));
                if (working > 0) titleBuf.append(" · ").append(DeckStrings.t(this, "svc_working_cnt", working));
                if (input == 0 && working == 0 && idle > 0) titleBuf.append(" · ").append(DeckStrings.t(this, "svc_ready_cnt", idle));
                if (awake) titleBuf.append(" · ").append(DeckStrings.t(this, "svc_awake_tag"));
                title = titleBuf.toString();

                JSONArray list = ov.optJSONArray("sessions");
                if (list != null) {
                    inbox = new Notification.InboxStyle().setBigContentTitle(title);
                    int shown = 0;
                    String topLine = null;
                    String topSessionId = null;
                    for (int k = 0; k < list.length() && shown < 5; k++) {
                        JSONObject s = list.optJSONObject(k);
                        if (s == null) continue;
                        String st = s.optString("state", "ended");
                        if ("ended".equals(st)) continue;
                        String iconGlyph = "input".equals(st) ? "⚠" : "working".equals(st) ? "●" : "✓";
                        String sTitle = s.optString("title", DeckStrings.t(this, "svc_session_default"));
                        String sStatus = s.optString("status", "");
                        String sDetail = s.optString("detail", "");
                        String line = iconGlyph + " " + sTitle;
                        if (!sStatus.isEmpty()) line += " — " + sStatus;
                        else if (!sDetail.isEmpty()) line += " — " + sDetail;
                        else if ("input".equals(st)) line += " — " + DeckStrings.t(this, "svc_wait_input");
                        else if ("working".equals(st)) line += " — " + DeckStrings.t(this, "svc_working");
                        else line += " — " + DeckStrings.t(this, "svc_ready");
                        inbox.addLine(line);
                        if (topLine == null) {
                            topLine = line;
                            topSessionId = s.optString("id", "");
                            largeIconRes = agentIcon(s.optString("agent", ""));
                        }
                        shown++;
                    }
                    if (topLine != null) {
                        text = topLine;
                    }
                    if (topSessionId != null && topSessionId.matches("[A-Za-z0-9-]{8,64}") && (input > 0 || shown == 1)) {
                        openIntent.putExtra(DeckWidget.EXTRA_SESSION, topSessionId);
                    }
                    if (awake) {
                        inbox.setSummaryText(DeckStrings.t(this, "svc_wakelock_summary"));
                    } else if (running > shown) {
                        inbox.setSummaryText(DeckStrings.t(this, "svc_more_active", running - shown));
                    }
                }
            }
        }

        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_menu_manage)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setVisibility(lockscreenOn ? Notification.VISIBILITY_PUBLIC : Notification.VISIBILITY_PRIVATE)
                .setContentIntent(PendingIntent.getActivity(this, 0, openIntent, flags))
                .addAction(new Notification.Action.Builder((Icon) null, DeckStrings.t(this, awake ? "svc_act_unlock" : "svc_act_lock"),
                        PendingIntent.getService(this, 1, new Intent(serviceIntent).setAction(packageName + (awake ? ".service_wake_unlock" : ".service_wake_lock")), flags)).build())
                .addAction(new Notification.Action.Builder((Icon) null, DeckStrings.t(this, "svc_act_stop"),
                        PendingIntent.getService(this, 2, new Intent(serviceIntent).setAction(packageName + ".service_stop"), flags)).build());

        if (inbox != null) {
            builder.setStyle(inbox);
        }
        if (largeIconRes != 0) {
            builder.setLargeIcon(Icon.createWithResource(this, largeIconRes));
        }
        return builder.build();
    }
}
