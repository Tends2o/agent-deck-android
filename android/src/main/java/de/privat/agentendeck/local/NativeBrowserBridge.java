package de.privat.agentendeck.local;

import android.content.Context;
import android.os.Process;
import android.system.Os;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/**
 * Authenticated loopback HTTP/1.1 JSON server exposing NativeBrowserView
 * to the local Node server (native-browser-proxy.mjs) and deck-browser CLI.
 */
final class NativeBrowserBridge {
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;

    private final Context context;
    private final NativeBrowserView browser;
    private final int pid = Process.myPid();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final ExecutorService statusPushPool = Executors.newSingleThreadExecutor();
    private final AtomicReference<JSONObject> pendingStatus = new AtomicReference<>();

    private volatile boolean running;
    private volatile int port;
    private ServerSocket serverSocket;
    private Thread acceptThread;

    NativeBrowserBridge(Context context, NativeBrowserView browser) {
        this.context = context.getApplicationContext();
        this.browser = browser;
    }

    synchronized boolean start() {
        if (this.running) return true;
        try {
            ServerSocket ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 32);
            this.serverSocket = ss;
            this.port = ss.getLocalPort();
            this.running = true;
            writeDiscoveryFile();
            this.acceptThread = new Thread(this::acceptLoop, "deck-native-browser-bridge");
            this.acceptThread.setDaemon(true);
            this.acceptThread.start();
            return true;
        } catch (Throwable t) {
            stop();
            return false;
        }
    }

    synchronized void stop() {
        this.running = false;
        ServerSocket ss = this.serverSocket;
        this.serverSocket = null;
        if (ss != null) {
            try { ss.close(); } catch (Throwable ignored) {}
        }
        removeDiscoveryFileIfOwned();
        this.workers.shutdownNow();
        this.statusPushPool.shutdownNow();
    }

    int getPort() {
        return this.port;
    }

    void pushStatusToServer(String baseUrl, String token, JSONObject status) {
        if (!this.running || baseUrl == null || baseUrl.isEmpty() || token == null || token.isEmpty() || status == null) {
            return;
        }
        boolean wasNull = this.pendingStatus.getAndSet(status) == null;
        if (!wasNull) return;
        try {
            this.statusPushPool.execute(() -> {
                while (this.running) {
                    JSONObject next = this.pendingStatus.getAndSet(null);
                    if (next == null) break;
                    postJsonQuiet(baseUrl + "/api/browser/native-event", token, next);
                }
            });
        } catch (Throwable ignored) {}
    }

    private void postJsonQuiet(String target, String token, JSONObject payload) {
        HttpURLConnection conn = null;
        try {
            byte[] data = payload.toString().getBytes(StandardCharsets.UTF_8);
            conn = (HttpURLConnection) new URL(target).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(1200);
            conn.setReadTimeout(1500);
            conn.setInstanceFollowRedirects(false);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try (OutputStream out = conn.getOutputStream()) {
                out.write(data);
            }
            conn.getResponseCode();
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private File discoveryFile() {
        File dir = new File(Engine.home(this.context), ".agent-deck");
        dir.mkdirs();
        return new File(dir, "native-browser.json");
    }

    private void writeDiscoveryFile() {
        try {
            JSONObject obj = new JSONObject()
                    .put("port", this.port)
                    .put("pid", this.pid)
                    .put("pkg", this.context.getPackageName())
                    .put("startedAt", System.currentTimeMillis());
            File f = discoveryFile();
            File tmp = new File(f.getPath() + ".tmp." + this.pid);
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
            try { Os.chmod(tmp.getPath(), 0600); } catch (Throwable ignored) {}
            tmp.renameTo(f);
        } catch (Throwable ignored) {}
    }

    private void removeDiscoveryFileIfOwned() {
        File f = discoveryFile();
        if (!f.isFile()) return;
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[4096];
            int n = in.read(buf);
            if (n > 0) {
                JSONObject obj = new JSONObject(new String(buf, 0, n, StandardCharsets.UTF_8));
                if (obj.optInt("pid", -1) == this.pid && obj.optInt("port", -1) == this.port) {
                    f.delete();
                }
            }
        } catch (Throwable ignored) {}
    }

    private void acceptLoop() {
        while (this.running) {
            try {
                ServerSocket ss = this.serverSocket;
                if (ss == null) break;
                Socket sock = ss.accept();
                if (!this.running) {
                    try { sock.close(); } catch (Throwable ignored) {}
                    break;
                }
                this.workers.execute(() -> handleClient(sock));
            } catch (IOException e) {
                if (!this.running) break;
            } catch (Throwable ignored) {}
        }
    }

    private void handleClient(Socket sock) {
        try {
            sock.setSoTimeout(940000);
            BufferedInputStream in = new BufferedInputStream(sock.getInputStream(), 16384);
            OutputStream out = sock.getOutputStream();

            String reqLine = readLineCrlf(in, 8192);
            if (reqLine == null || reqLine.isEmpty()) {
                return;
            }
            String[] parts = reqLine.split(" ");
            if (parts.length < 2) {
                sendJson(out, 400, errJson("BAD_REQUEST", "Ungültige HTTP-Anfrage."));
                return;
            }
            String method = parts[0].trim().toUpperCase(Locale.ROOT);
            String rawTarget = parts[1].trim();
            int qIdx = rawTarget.indexOf('?');
            String path = qIdx >= 0 ? rawTarget.substring(0, qIdx) : rawTarget;

            Map<String, String> headers = new HashMap<>();
            for (int i = 0; i < 64; i++) {
                String line = readLineCrlf(in, 8192);
                if (line == null || line.isEmpty()) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            line.substring(colon + 1).trim());
                }
            }

            if (!isAuthorized(headers.get("authorization"))) {
                sendJson(out, 401, errJson("UNAUTHORIZED", "Verbindungsschlüssel fehlt oder ist ungültig."));
                return;
            }

            byte[] bodyBytes = readRequestBody(in, headers);
            JSONObject body = new JSONObject();
            if (bodyBytes.length > 0) {
                String text = new String(bodyBytes, StandardCharsets.UTF_8).trim();
                if (!text.isEmpty()) {
                    try {
                        body = new JSONObject(text);
                    } catch (Exception e) {
                        sendJson(out, 400, errJson("INVALID_JSON", "Ungültiges JSON."));
                        return;
                    }
                }
            }

            JSONObject reply = dispatch(method, path, body);
            sendJson(out, 200, reply);
        } catch (NativeBrowserView.ApiError ae) {
            try {
                sendJson(sock.getOutputStream(), ae.httpStatus, errJson(ae.code, ae.getMessage()));
            } catch (Throwable ignored) {}
        } catch (Throwable t) {
            try {
                sendJson(sock.getOutputStream(), 500, errJson("INTERNAL_ERROR", String.valueOf(t.getMessage())));
            } catch (Throwable ignored) {}
        } finally {
            try { sock.close(); } catch (Throwable ignored) {}
        }
    }

    private boolean isAuthorized(String authHeader) {
        if (authHeader == null || !authHeader.startsWith("Bearer ")) return false;
        String got = authHeader.substring(7).trim();
        String expected = Engine.token(this.context);
        if (expected == null || expected.isEmpty()) return false;
        return MessageDigest.isEqual(got.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8));
    }

    private JSONObject dispatch(String method, String path, JSONObject b) throws NativeBrowserView.ApiError {
        if ("/health".equals(path) && "GET".equals(method)) {
            JSONObject r = new JSONObject();
            try { r.put("ok", true).put("backend", "native-webview"); } catch (Exception ignored) {}
            return r;
        }
        if ("/status".equals(path) && "GET".equals(method)) {
            return browser.getStatus();
        }
        if ("/tabs".equals(path) && "GET".equals(method)) {
            return browser.cmdTabs();
        }
        if (!"POST".equals(method)) {
            throw new NativeBrowserView.ApiError(404, "NOT_FOUND", "Unbekannter Endpunkt.");
        }
        switch (path) {
            case "/start":
                return browser.cmdStart(b.isNull("mode") ? null : b.optString("mode", null));
            case "/goto":
                return browser.cmdGoto(b.optString("url", ""), b.optString("wait", "load"));
            case "/snapshot":
                return browser.cmdSnapshot(b.optInt("maxElements", 80), b.optInt("maxText", 2500), b.optBoolean("all", false));
            case "/click": {
                Double x = (b.has("x") && !b.isNull("x")) ? b.optDouble("x") : null;
                Double y = (b.has("y") && !b.isNull("y")) ? b.optDouble("y") : null;
                if (x != null && Double.isNaN(x)) x = null;
                if (y != null && Double.isNaN(y)) y = null;
                return browser.cmdClick(b.optString("target", ""), x, y, b.optBoolean("double", false));
            }
            case "/type":
                return browser.cmdType(b.optString("target", ""), b.optString("text", ""),
                        b.optBoolean("clear", false), b.optBoolean("submit", false));
            case "/select":
                return browser.cmdSelect(b.optString("target", ""), b.optString("value", ""));
            case "/key":
                return browser.cmdKey(b.optString("key", ""));
            case "/scroll": {
                String dir = b.has("direction") && !b.isNull("direction")
                        ? String.valueOf(b.opt("direction"))
                        : (b.has("deltaY") && !b.isNull("deltaY") ? String.valueOf(b.opt("deltaY")) : "down");
                return browser.cmdScroll(dir);
            }
            case "/wait":
                return browser.cmdWait(b.optLong("ms", 500L));
            case "/wait-for":
                return browser.cmdWaitFor(b.optString("query", ""), b.optLong("timeoutMs", 10000L));
            case "/nav":
                return browser.cmdNav(b.optString("action", ""));
            case "/mode":
                return browser.cmdMode(b.optString("mode", ""));
            case "/tabs/new":
                return browser.cmdNewTab(b.optString("url", "about:blank"));
            case "/tabs/switch":
                return browser.cmdSwitchTab(extractTabTarget(b));
            case "/tabs/close":
                return browser.cmdCloseTab(extractTabTarget(b));
            case "/screenshot":
                return browser.cmdScreenshot(b.optString("format", "jpeg"), b.optBoolean("fullPage", false));
            case "/eval":
                return browser.cmdEval(b.optString("expression", ""));
            case "/handoff":
                return browser.cmdHandoff(b.optString("reason", ""), b.optBoolean("wait", true), b.optLong("timeoutMs", 300000L));
            case "/stop":
                browser.emergencyStop();
                try { return new JSONObject().put("ok", true); } catch (Exception e) { return new JSONObject(); }
            case "/resume":
                return browser.resumeFromUser();
            case "/close":
                return browser.cmdClose();
            default:
                throw new NativeBrowserView.ApiError(404, "NOT_FOUND", "Unbekannter Endpunkt.");
        }
    }

    private static String extractTabTarget(JSONObject b) {
        if (b.has("target") && !b.isNull("target")) return String.valueOf(b.opt("target"));
        if (b.has("id") && !b.isNull("id")) return String.valueOf(b.opt("id"));
        if (b.has("index") && !b.isNull("index")) return String.valueOf(b.opt("index"));
        return "";
    }

    private static byte[] readRequestBody(InputStream in, Map<String, String> headers) throws IOException, NativeBrowserView.ApiError {
        String te = headers.get("transfer-encoding");
        if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            while (true) {
                String sizeLine = readLineCrlf(in, 128);
                if (sizeLine == null) throw new EOFException("Unvollständiger Chunk.");
                int semi = sizeLine.indexOf(';');
                if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
                int chunkSize;
                try {
                    chunkSize = Integer.parseInt(sizeLine.trim(), 16);
                } catch (NumberFormatException e) {
                    throw new NativeBrowserView.ApiError(400, "BAD_REQUEST", "Ungültige Chunk-Größe.");
                }
                if (chunkSize == 0) {
                    String trailer;
                    do { trailer = readLineCrlf(in, 4096); } while (trailer != null && !trailer.isEmpty());
                    break;
                }
                if (out.size() + chunkSize > MAX_BODY_BYTES) {
                    throw new NativeBrowserView.ApiError(413, "PAYLOAD_TOO_LARGE", "Anfrage zu groß.");
                }
                byte[] buf = new byte[chunkSize];
                readExact(in, buf);
                out.write(buf);
                readLineCrlf(in, 16);
            }
            return out.toByteArray();
        }
        String clStr = headers.get("content-length");
        if (clStr == null || clStr.isEmpty()) return new byte[0];
        int len;
        try {
            len = Integer.parseInt(clStr.trim());
        } catch (NumberFormatException e) {
            throw new NativeBrowserView.ApiError(400, "BAD_REQUEST", "Ungültiges Content-Length.");
        }
        if (len <= 0) return new byte[0];
        if (len > MAX_BODY_BYTES) throw new NativeBrowserView.ApiError(413, "PAYLOAD_TOO_LARGE", "Anfrage zu groß.");
        byte[] buf = new byte[len];
        readExact(in, buf);
        return buf;
    }

    private static void readExact(InputStream in, byte[] dst) throws IOException {
        int off = 0;
        while (off < dst.length) {
            int n = in.read(dst, off, dst.length - off);
            if (n < 0) throw new EOFException("Vorzeitiges Stream-Ende.");
            off += n;
        }
    }

    private static String readLineCrlf(InputStream in, int maxLen) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(64);
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') {
                if (out.size() >= maxLen) throw new IOException("Zeile zu lang");
                out.write(b);
            }
        }
        if (b == -1 && out.size() == 0) return null;
        return out.toString(StandardCharsets.UTF_8.name());
    }

    private static void sendJson(OutputStream out, int status, JSONObject payload) throws IOException {
        byte[] body = (payload == null ? "{}" : payload.toString()).getBytes(StandardCharsets.UTF_8);
        String reason = statusReason(status);
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static String statusReason(int code) {
        switch (code) {
            case 200: return "OK";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 408: return "Request Timeout";
            case 409: return "Conflict";
            case 413: return "Payload Too Large";
            case 503: return "Service Unavailable";
            case 504: return "Gateway Timeout";
            default: return "Error";
        }
    }

    private static JSONObject errJson(String code, String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("code", code == null ? "ERROR" : code);
            o.put("error", msg == null ? "Unbekannter Fehler" : msg);
        } catch (Exception ignored) {}
        return o;
    }
}
