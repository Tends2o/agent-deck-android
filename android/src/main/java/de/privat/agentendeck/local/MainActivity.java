package de.privat.agentendeck.local;

import android.app.Activity;
import android.app.DownloadManager;
import android.app.NotificationManager;
import android.appwidget.AppWidgetManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Insets;
import android.media.AudioRecord;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final int BG_COLOR = -16185077;
    private static volatile boolean foreground;
    private File captureFile;
    private ValueCallback<Uri[]> chooser;
    private ValueCallback<Uri[]> browserChooser;
    private LocalMicBridge micBridge;
    private NativeBrowserView nativeBrowser;
    private NativeBrowserBridge browserBridge;
    private volatile String pendingSession;
    private SharedPreferences prefs;
    private AudioRecord recorder;
    private volatile boolean recording;
    private SpeechRecognizer speechRecognizer;
    private volatile boolean transcribing;
    private WebView web;
    private volatile String pendingVoiceMode = "local";
    private volatile String pendingVoiceLang = "auto";
    private volatile String pendingBridgeKey = null;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean voiceKeepListening;
    private volatile boolean voiceCancelling;
    private volatile boolean voiceSegmentActive;
    private final StringBuilder voiceAccumulated = new StringBuilder();
    private String voiceLastPartial = "";
    private long voiceStartedAt;
    private long voiceLastSpeechAt;
    private Runnable voiceRestartTask;
    private Runnable voiceStopFallbackTask;
    private static final long VOICE_SILENCE_AUTO_STOP_MS = 25000L;
    private static final long VOICE_MAX_DURATION_MS = 300000L;
    private static final long VOICE_SPEECH_COMPLETE_SILENCE_MS = 6000L;
    private static final long VOICE_SPEECH_POSSIBLE_SILENCE_MS = 6000L;
    private static final long VOICE_SPEECH_MIN_LENGTH_MS = 60000L;
    private final ExecutorService io = Executors.newFixedThreadPool(3);

    static boolean isForeground() {
        return foreground;
    }

    static SharedPreferences migratedPrefs(Context context) {
        SharedPreferences sharedPreferences = context.getSharedPreferences("deck", 0);
        Engine.token(context);
        if (!sharedPreferences.getBoolean("standalone_v3", false)) {
            sharedPreferences.edit().putString("url", BuildConfig.SERVER_URL).putBoolean("standalone_v3", true).apply();
        }
        return sharedPreferences;
    }

    public String url() {
        return this.prefs.getString("url", BuildConfig.SERVER_URL);
    }

    public String token() {
        return Engine.token(this);
    }

    @Override
    public void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        this.prefs = migratedPrefs(this);
        this.pendingSession = widgetSession(getIntent());
        this.micBridge = new LocalMicBridge(new LocalMicBridge.Listener() {
            @Override
            public final void onState(boolean z, int i) {
                MainActivity.this.m33lambda$onCreate$0$deprivatagentendecklocalMainActivity(z, i);
            }
        });
        this.web = new WebView(this);
        this.web.setBackgroundColor(BG_COLOR);
        WebSettings settings = this.web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(2);
        settings.setTextZoom(100);
        settings.setMediaPlaybackRequiresUserGesture(true);
        this.web.addJavascriptInterface(new Native(), "Android");
        this.web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView webView, WebResourceRequest webResourceRequest) {
                String str;
                Uri url = webResourceRequest.getUrl();
                if (!"deck.local".equals(url.getHost())) {
                    return null;
                }
                String path = url.getPath();
                if (path == null || path.equals("/")) {
                    path = "/index.html";
                }
                if (path.contains("..")) {
                    return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
                }
                String strSubstring = path.substring(1);
                if (strSubstring.endsWith(".html")) {
                    str = "text/html";
                } else if (strSubstring.endsWith(".css")) {
                    str = "text/css";
                } else if (strSubstring.endsWith(".js")) {
                    str = "application/javascript";
                } else {
                    str = strSubstring.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
                }
                try {
                    return new WebResourceResponse(str, "UTF-8", MainActivity.this.getAssets().open(strSubstring));
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView webView, WebResourceRequest webResourceRequest) {
                String path;
                Uri url = webResourceRequest.getUrl();
                String host = url.getHost();
                if ("deck.local".equals(host)) {
                    return false;
                }
                Uri uri = Uri.parse(MainActivity.this.url());
                if (host != null && host.equals(uri.getHost()) && url.getPort() == uri.getPort() && ((path = url.getPath()) == null || !path.startsWith("/preview/"))) {
                    return false;
                }
                MainActivity.this.open(url.toString());
                return true;
            }
        });
        this.web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> valueCallback, WebChromeClient.FileChooserParams fileChooserParams) {
                if (MainActivity.this.chooser != null) {
                    MainActivity.this.chooser.onReceiveValue(null);
                }
                MainActivity.this.chooser = valueCallback;
                Intent intent = new Intent("android.intent.action.OPEN_DOCUMENT");
                intent.addCategory("android.intent.category.OPENABLE");
                intent.setType("*/*");
                intent.putExtra("android.intent.extra.ALLOW_MULTIPLE", true);
                try {
                    MainActivity.this.startActivityForResult(intent, 30);
                } catch (Exception e) {
                    MainActivity.this.chooser.onReceiveValue(null);
                    MainActivity.this.chooser = null;
                    MainActivity.this.toast(DeckStrings.t(MainActivity.this, "no_file_picker"));
                }
                return true;
            }
        });
        this.web.setDownloadListener(new DownloadListener() {
            @Override
            public final void onDownloadStart(String str, String str2, String str3, String str4, long j) {
                MainActivity.this.m34lambda$onCreate$1$deprivatagentendecklocalMainActivity(str, str2, str3, str4, j);
            }
        });
        FrameLayout frameLayout = new FrameLayout(this);
        frameLayout.setBackgroundColor(BG_COLOR);
        frameLayout.addView(this.web, new FrameLayout.LayoutParams(-1, -1));
        this.nativeBrowser = new NativeBrowserView(this, new NativeBrowserView.Host() {
            @Override
            public Activity activity() {
                return MainActivity.this;
            }

            @Override
            public void onStatusChanged(JSONObject status) {
                if (status != null) {
                    js("window.deckNativeBrowserEvent&&window.deckNativeBrowserEvent(" + status.toString() + ")");
                    if (MainActivity.this.browserBridge != null) {
                        MainActivity.this.browserBridge.pushStatusToServer(MainActivity.this.url(), MainActivity.this.token(), status);
                    }
                }
            }

            @Override
            public void onFullscreenChanged(boolean fullscreen) {
                js("window.deckNativeBrowserFullscreen&&window.deckNativeBrowserFullscreen(" + fullscreen + ")");
            }

            @Override
            public void onOpenExternalUrl(String url) {
                MainActivity.this.open(url);
            }

            @Override
            public void onRequestFileChooser(ValueCallback<Uri[]> callback) {
                if (MainActivity.this.browserChooser != null) {
                    MainActivity.this.browserChooser.onReceiveValue(null);
                }
                MainActivity.this.browserChooser = callback;
                Intent intent = new Intent("android.intent.action.OPEN_DOCUMENT");
                intent.addCategory("android.intent.category.OPENABLE");
                intent.setType("*/*");
                intent.putExtra("android.intent.extra.ALLOW_MULTIPLE", true);
                try {
                    MainActivity.this.startActivityForResult(intent, 32);
                } catch (Exception e) {
                    if (MainActivity.this.browserChooser != null) {
                        MainActivity.this.browserChooser.onReceiveValue(null);
                        MainActivity.this.browserChooser = null;
                    }
                    MainActivity.this.toast(DeckStrings.t(MainActivity.this, "no_file_picker"));
                }
            }

            @Override
            public void onDownloadRequested(String dlUrl, String userAgent, String contentDisposition, String mimeType) {
                MainActivity.this.enqueueExternalDownload(dlUrl, userAgent, contentDisposition, mimeType);
            }

            @Override
            public void onHaptic() {
                new Native().haptic();
            }
        });
        frameLayout.addView(this.nativeBrowser, new FrameLayout.LayoutParams(-1, -1));
        this.browserBridge = new NativeBrowserBridge(this, this.nativeBrowser);
        this.browserBridge.start();
        setContentView(frameLayout);
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                getWindow().setDecorFitsSystemWindows(false);
                frameLayout.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                    @Override
                    public final WindowInsets onApplyWindowInsets(View view, WindowInsets windowInsets) {
                        return MainActivity.lambda$onCreate$2(view, windowInsets);
                    }
                });
                frameLayout.requestApplyInsets();
            } else {
                frameLayout.setFitsSystemWindows(true);
            }
        } catch (Throwable th) {
        }
        bootstrapAndLoad();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0
                && !this.prefs.getBoolean("asked_notifications", false)) {
            this.prefs.edit().putBoolean("asked_notifications", true).apply();
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 43);
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        foreground = true;
    }

    /* synthetic */ void m33lambda$onCreate$0$deprivatagentendecklocalMainActivity(boolean z, int i) {
        js("window.deckMicActive&&window.deckMicActive(" + z + "," + i + ")");
    }

    /* synthetic */ void m34lambda$onCreate$1$deprivatagentendecklocalMainActivity(String str, String str2, String str3, String str4, long j) {
        new Native().download(str, "Agent-Deck-Datei");
    }

    static /* synthetic */ WindowInsets lambda$onCreate$2(View view, WindowInsets windowInsets) {
        Insets insets = windowInsets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
        view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
        return WindowInsets.CONSUMED;
    }

    static boolean isHealthy(String base, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/health").openConnection();
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestMethod("GET");
            return conn.getResponseCode() == 200;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean startEngine(Context context) {
        try {
            Engine.startService(context);
            return true;
        } catch (Throwable th) {
            return false;
        }
    }

    private void bootstrapAndLoad() {
        final String strUrl = url();
        this.io.execute(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m28x2c0c1865(strUrl);
            }
        });
    }

    /* synthetic */ void m28x2c0c1865(String str) {
        if (!Engine.isInstalled(this)) {
            runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.m25x15dc7908();
                }
            });
            try {
                Thread.sleep(400L);
                Engine.install(this, new Engine.Progress() {
                    @Override
                    public final void update(int i, String str2) {
                        MainActivity.this.m26x1d41ae27(i, str2);
                    }
                });
                js("window.setupProgress&&setupProgress(100," + JSONObject.quote(DeckStrings.t(this, "starting_service")) + ")");
            } catch (Throwable th) {
                js("window.setupError&&setupError(" + JSONObject.quote(String.valueOf(th)) + ")");
                return;
            }
        }
        startEngine(this);
        boolean zIsHealthy = isHealthy(str, 350);
        for (int i = 0; i < 120 && !zIsHealthy; i++) {
            try {
                Thread.sleep(250L);
                zIsHealthy = isHealthy(str, 300);
            } catch (InterruptedException e) {
            }
        }
        final String str2 = zIsHealthy ? str + "/" : "http://deck.local/index.html";
        runOnUiThread(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m27x24a6e346(str2);
            }
        });
    }

    /* synthetic */ void m25x15dc7908() {
        if (this.web != null) {
            this.web.loadUrl("http://deck.local/setup.html");
        }
    }

    /* synthetic */ void m26x1d41ae27(int i, String str) {
        js("window.setupProgress&&setupProgress(" + i + "," + JSONObject.quote(str) + ")");
    }

    /* synthetic */ void m27x24a6e346(String str) {
        if (this.web != null) {
            this.web.loadUrl(str);
        }
    }

    private static String widgetSession(Intent intent) {
        String stringExtra = intent == null ? null : intent.getStringExtra("session");
        if (stringExtra == null || !stringExtra.matches("[A-Za-z0-9-]{8,64}")) {
            return null;
        }
        return stringExtra;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String strWidgetSession = widgetSession(intent);
        if (strWidgetSession != null) {
            js("window.deckOpenSession&&window.deckOpenSession(" + JSONObject.quote(strWidgetSession) + ")");
        }
    }

    public void toast(final String str) {
        runOnUiThread(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m37lambda$toast$7$deprivatagentendecklocalMainActivity(str);
            }
        });
    }

    /* synthetic */ void m37lambda$toast$7$deprivatagentendecklocalMainActivity(String str) {
        Toast.makeText(this, str, 1).show();
    }

    private void js(final String str) {
        runOnUiThread(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m29lambda$js$8$deprivatagentendecklocalMainActivity(str);
            }
        });
    }

    /* synthetic */ void m29lambda$js$8$deprivatagentendecklocalMainActivity(String str) {
        if (this.web != null) {
            this.web.evaluateJavascript(str, null);
        }
    }

    public void voice(String str, String str2) {
        String strQuote = JSONObject.quote(str);
        if (str2 == null) {
            str2 = "";
        }
        js("window.deckVoice&&window.deckVoice(" + strQuote + "," + JSONObject.quote(str2) + ")");
    }

    public boolean ownApi(String str) {
        if (str != null) {
            if (str.startsWith(url() + "/api/")) {
                return true;
            }
        }
        return false;
    }

    public static boolean isLocalUrl(Uri uri) {
        if (uri == null) {
            return false;
        }
        String host = uri.getHost();
        if ("http".equals(uri.getScheme())) {
            return "127.0.0.1".equals(host) || "localhost".equals(host);
        }
        return false;
    }

    public void open(final String str) {
        if (str == null) {
            return;
        }
        final Uri uri = Uri.parse(str);
        if ("https".equals(uri.getScheme()) || isLocalUrl(uri)) {
            runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.m35lambda$open$9$deprivatagentendecklocalMainActivity(str, uri);
                }
            });
        }
    }

    /* synthetic */ void m35lambda$open$9$deprivatagentendecklocalMainActivity(String str, Uri uri) {
        try {
            boolean preview = str.startsWith(url() + "/preview/")
                    || (isLocalUrl(uri) && (uri.getPort() == BuildConfig.DECK_PREVIEW_PORT
                            || (uri.getPath() != null && uri.getPath().startsWith("/_deck/"))));
            if (preview) {
                startActivity(new Intent(this, (Class<?>) PreviewActivity.class).putExtra("url", str));
            } else {
                startActivity(new Intent("android.intent.action.VIEW", uri));
            }
        } catch (Exception e) {
            toast(DeckStrings.t(this, "no_browser"));
        }
    }

    private final class Native {
        private Native() {
        }

        @JavascriptInterface
        public String config() {
            try {
                return new JSONObject().put("url", MainActivity.this.url()).put("token", MainActivity.this.token()).toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void saveConfig(String str) {
            try {
                JSONObject jSONObject = new JSONObject(str);
                String strReplaceAll = jSONObject.getString("url").replaceAll("/$", "");
                Uri uri = Uri.parse(strReplaceAll);
                if (("https".equals(uri.getScheme()) || MainActivity.isLocalUrl(uri)) && uri.getHost() != null && uri.getQuery() == null && uri.getFragment() == null) {
                    MainActivity.this.prefs.edit().putString("url", strReplaceAll).putString("token", jSONObject.getString("token")).apply();
                    DeckWidget.request(MainActivity.this);
                    return;
                }
                throw new Exception();
            } catch (Exception e) {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "invalid_url", BuildConfig.SERVER_URL));
            }
        }

        @JavascriptInterface
        public void haptic() {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m43lambda$haptic$0$deprivatagentendecklocalMainActivity$Native();
                }
            });
        }

        /* synthetic */ void m43lambda$haptic$0$deprivatagentendecklocalMainActivity$Native() {
            try {
                int i = Build.VERSION.SDK_INT;
                MainActivity mainActivity = MainActivity.this;
                if (i >= 31) {
                    VibratorManager vibratorManager = (VibratorManager) mainActivity.getSystemService("vibrator_manager");
                    if (vibratorManager != null) {
                        vibratorManager.getDefaultVibrator().vibrate(VibrationEffect.createOneShot(18L, -1));
                    }
                } else {
                    Vibrator vibrator = (Vibrator) mainActivity.getSystemService("vibrator");
                    if (vibrator != null) {
                        vibrator.vibrate(VibrationEffect.createOneShot(18L, -1));
                    }
                }
            } catch (Throwable th) {
            }
        }

        @JavascriptInterface
        public void copy(final String str) {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m41lambda$copy$1$deprivatagentendecklocalMainActivity$Native(str);
                }
            });
        }

        /* synthetic */ void m41lambda$copy$1$deprivatagentendecklocalMainActivity$Native(String str) {
            ((ClipboardManager) MainActivity.this.getSystemService("clipboard")).setPrimaryClip(ClipData.newPlainText("Agent Deck Local", str));
        }

        @JavascriptInterface
        public String clipboard() {
            try {
                ClipboardManager clipboardManager = (ClipboardManager) MainActivity.this.getSystemService("clipboard");
                return clipboardManager.hasPrimaryClip() ? clipboardManager.getPrimaryClip().getItemAt(0).coerceToText(MainActivity.this).toString() : "";
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void openUrl(String str) {
            MainActivity.this.open(str);
        }

        @JavascriptInterface
        public String pendingSession() {
            String str = MainActivity.this.pendingSession;
            MainActivity.this.pendingSession = null;
            return str == null ? "" : str;
        }

        /* synthetic */ void m47xfd33ccf5() {
            MainActivity.this.wakeEngineAndReconnect();
        }

        @JavascriptInterface
        public void startLocalService() {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m47xfd33ccf5();
                }
            });
        }

        @JavascriptInterface
        public void startMicBridge(final String str) {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m48x27a09232(str);
                }
            });
        }

        /* synthetic */ void m48x27a09232(String str) {
            int iCheckSelfPermission = MainActivity.this.checkSelfPermission("android.permission.RECORD_AUDIO");
            MainActivity mainActivity = MainActivity.this;
            if (iCheckSelfPermission != 0) {
                mainActivity.pendingBridgeKey = str;
                MainActivity.this.requestPermissions(new String[]{"android.permission.RECORD_AUDIO"}, 42);
            } else {
                mainActivity.launchMicBridge(str);
            }
        }

        /* synthetic */ void m50xfea38e79() {
            if (MainActivity.this.micBridge != null) {
                MainActivity.this.micBridge.stop();
            }
        }

        @JavascriptInterface
        public void stopMicBridge() {
            MainActivity.this.io.execute(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m50xfea38e79();
                }
            });
        }

        @JavascriptInterface
        public void wakeVoiceBridge(String str) {
            startMicBridge(str);
        }

        @JavascriptInterface
        public void pinWidget() {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m46xe30f6a5();
                }
            });
        }

        /* synthetic */ void m46xe30f6a5() {
            AppWidgetManager appWidgetManager = AppWidgetManager.getInstance(MainActivity.this);
            if (appWidgetManager.isRequestPinAppWidgetSupported()) {
                appWidgetManager.requestPinAppWidget(new ComponentName(MainActivity.this, (Class<?>) DeckWidget.class), null, null);
            } else {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "pin_widget_manual"));
            }
        }

        @JavascriptInterface
        public void download(final String str, final String str2) {
            if (MainActivity.this.ownApi(str)) {
                MainActivity.this.runOnUiThread(new Runnable() {
                    @Override
                    public final void run() {
                        Native.this.m42x4858518f(str2, str);
                    }
                });
            }
        }

        /* synthetic */ void m42x4858518f(String str, String str2) {
            try {
                String strReplaceAll = str.replaceAll("[^\\p{L}\\p{N}._ -]", "_");
                if (strReplaceAll.isEmpty()) {
                    strReplaceAll = "Agent-Deck-Datei";
                }
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(str2));
                request.addRequestHeader("Authorization", "Bearer " + MainActivity.this.token());
                request.setTitle(strReplaceAll);
                request.setNotificationVisibility(1);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, strReplaceAll);
                ((DownloadManager) MainActivity.this.getSystemService("download")).enqueue(request);
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "download_started"));
            } catch (Exception e) {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "download_failed"));
            }
        }

        @JavascriptInterface
        public void openDocument(final String target, final String filename, final String mime) {
            if (!MainActivity.this.ownApi(target)) return;
            MainActivity.this.io.execute(() -> downloadAndOpen(target, filename, mime));
        }

        /** Lädt ein Dokument vom eigenen Server in den Cache und öffnet es mit einer passenden App. */
        private void downloadAndOpen(String target, String filename, String mime) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(target).openConnection();
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(30000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Authorization", "Bearer " + MainActivity.this.token());
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
                File dir = new File(MainActivity.this.getCacheDir(), "shared");
                dir.mkdirs();
                String name = filename.replaceAll("[^\\p{L}\\p{N}._ -]", "_");
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(new File(dir, name))) {
                    byte[] buffer = new byte[65536];
                    int count;
                    while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                }
                final Uri uri = Uri.parse("content://" + BuildConfig.APPLICATION_ID + ".files/" + Uri.encode(name));
                MainActivity.this.runOnUiThread(() -> Native.this.m44x70dd34cd(uri, mime));
            } catch (Exception e) {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "doc_open_failed"));
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        /* synthetic */ void m44x70dd34cd(Uri uri, String str) {
            try {
                MainActivity.this.startActivity(Intent.createChooser(new Intent("android.intent.action.VIEW").setDataAndType(uri, str).addFlags(1), DeckStrings.t(MainActivity.this, "open_with")));
            } catch (Exception e) {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "no_app_for_doc"));
            }
        }

        @JavascriptInterface
        public void capture() {
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m40lambda$capture$9$deprivatagentendecklocalMainActivity$Native();
                }
            });
        }

        /* synthetic */ void m40lambda$capture$9$deprivatagentendecklocalMainActivity$Native() {
            try {
                File file = new File(MainActivity.this.getCacheDir(), "shared");
                file.mkdirs();
                MainActivity.this.captureFile = new File(file, "kamera-" + System.currentTimeMillis() + ".jpg");
                Uri uri = Uri.parse("content://" + BuildConfig.APPLICATION_ID + ".files/" + MainActivity.this.captureFile.getName());
                Intent intent = new Intent("android.media.action.IMAGE_CAPTURE");
                intent.putExtra("output", uri);
                intent.addFlags(3);
                intent.setClipData(ClipData.newRawUri("Foto", uri));
                MainActivity.this.startActivityForResult(intent, 31);
            } catch (Exception e) {
                MainActivity.this.toast(DeckStrings.t(MainActivity.this, "no_camera"));
            }
        }

        @JavascriptInterface
        public void startRecording() {
            startRecording("local", "auto");
        }

        @JavascriptInterface
        public void startRecording(String str) {
            startRecording(str, "auto");
        }

        @JavascriptInterface
        public void startRecording(String mode, String lang) {
            boolean isCloud = "cloud".equals(mode) || "openrouter".equals(mode);
            MainActivity.this.pendingVoiceMode = isCloud ? "cloud" : "local";
            MainActivity.this.pendingVoiceLang = (lang == null || lang.trim().isEmpty()) ? "auto" : lang.trim();
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    Native.this.m49x8ce4790f();
                }
            });
        }

        /* synthetic */ void m49x8ce4790f() {
            if (MainActivity.this.recording || MainActivity.this.transcribing) {
                return;
            }
            int iCheckSelfPermission = MainActivity.this.checkSelfPermission("android.permission.RECORD_AUDIO");
            MainActivity mainActivity = MainActivity.this;
            if (iCheckSelfPermission != 0) {
                mainActivity.requestPermissions(new String[]{"android.permission.RECORD_AUDIO"}, 40);
            } else {
                mainActivity.beginVoice();
            }
        }

        @JavascriptInterface
        public boolean supportsContinuousVoice() {
            return true;
        }

        @JavascriptInterface
        public void stopRecording() {
            MainActivity.this.voiceKeepListening = false;
            MainActivity.this.voiceCancelling = false;
            if (MainActivity.this.recorder != null) {
                MainActivity.this.recording = false;
            }
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.stopLocalSpeechOnUi();
                }
            });
        }

        @JavascriptInterface
        public void cancelRecording() {
            MainActivity.this.voiceKeepListening = false;
            MainActivity.this.voiceCancelling = true;
            MainActivity.this.recording = false;
            MainActivity.this.runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.cancelLocalSpeechOnUi();
                }
            });
        }

        @JavascriptInterface
        public void setTheme(final String mode) {
            MainActivity.this.runOnUiThread(() -> MainActivity.this.applyNativeTheme(mode));
        }

        @JavascriptInterface
        public void setLanguage(final String lang) {
            DeckStrings.setLang(MainActivity.this, lang);
            MainActivity.this.runOnUiThread(() -> {
                if (MainActivity.this.nativeBrowser != null) {
                    MainActivity.this.nativeBrowser.applyLanguage();
                }
            });
            MainActivity.this.sendServiceAction(".service_refresh_notify");
            DeckWidget.request(MainActivity.this);
        }

        @JavascriptInterface
        public void browserSetBounds(final boolean visible, final float cssLeft, final float cssTop,
                                     final float cssWidth, final float cssHeight,
                                     final float winWidth, final float winHeight) {
            MainActivity.this.runOnUiThread(() -> {
                if (MainActivity.this.nativeBrowser == null || MainActivity.this.web == null) return;
                int vw = MainActivity.this.web.getWidth();
                int vh = MainActivity.this.web.getHeight();
                if (!visible || vw <= 0 || vh <= 0 || cssWidth <= 0 || cssHeight <= 0) {
                    MainActivity.this.nativeBrowser.setDockedBounds(false, 0, 0, 0, 0);
                    return;
                }
                float sx = vw / Math.max(1f, winWidth);
                float sy = vh / Math.max(1f, winHeight);
                int left = Math.max(0, Math.round(cssLeft * sx));
                int top = Math.max(0, Math.round(cssTop * sy));
                int right = Math.max(0, Math.round(vw - (cssLeft + cssWidth) * sx));
                int bottom = Math.max(0, Math.round(vh - (cssTop + cssHeight) * sy));
                MainActivity.this.nativeBrowser.setDockedBounds(true, left, top, right, bottom);
            });
        }

        @JavascriptInterface
        public String browserStatus() {
            return MainActivity.this.nativeBrowser != null
                    ? MainActivity.this.nativeBrowser.getStatus().toString()
                    : "{}";
        }

        @JavascriptInterface
        public void browserOpenUrl(final String url) {
            if (MainActivity.this.nativeBrowser != null) {
                MainActivity.this.nativeBrowser.loadUrlFromUiHost(url);
            }
        }

        @JavascriptInterface
        public void browserStop() {
            if (MainActivity.this.nativeBrowser != null) {
                MainActivity.this.nativeBrowser.emergencyStop();
            }
        }

        @JavascriptInterface
        public void browserResume() {
            if (MainActivity.this.nativeBrowser != null) {
                MainActivity.this.nativeBrowser.resumeFromUser();
            }
        }

        @JavascriptInterface
        public String getLanguage() {
            return DeckStrings.getSavedLang(MainActivity.this);
        }

        @JavascriptInterface
        public String notificationSettings() {
            try {
                NotificationManager nm = (NotificationManager) MainActivity.this.getSystemService(NotificationManager.class);
                boolean enabled = nm == null || nm.areNotificationsEnabled();
                if (Build.VERSION.SDK_INT >= 33) {
                    enabled = enabled && MainActivity.this.checkSelfPermission("android.permission.POST_NOTIFICATIONS") == 0;
                }
                return new JSONObject()
                        .put("granted", enabled)
                        .put("lockscreen", MainActivity.this.prefs.getBoolean("lockscreen_status", true))
                        .put("popups", MainActivity.this.prefs.getBoolean("popup_alerts", true))
                        .toString();
            } catch (Exception e) {
                return "{\"granted\":true,\"lockscreen\":true,\"popups\":true}";
            }
        }

        @JavascriptInterface
        public void saveNotificationSettings(String json) {
            try {
                JSONObject o = new JSONObject(json);
                SharedPreferences.Editor ed = MainActivity.this.prefs.edit();
                if (o.has("lockscreen")) ed.putBoolean("lockscreen_status", o.optBoolean("lockscreen", true));
                if (o.has("popups")) ed.putBoolean("popup_alerts", o.optBoolean("popups", true));
                ed.apply();
                MainActivity.this.sendServiceAction(".service_refresh_notify");
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void requestNotifications() {
            MainActivity.this.runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33 && MainActivity.this.checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0) {
                    MainActivity.this.requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 43);
                    return;
                }
                try {
                    Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, MainActivity.this.getPackageName());
                    MainActivity.this.startActivity(intent);
                } catch (Exception e) {
                    MainActivity.this.toast(DeckStrings.t(MainActivity.this, "notify_settings_err"));
                }
            });
        }

        @JavascriptInterface
        public void sendTestNotification() {
            MainActivity.this.sendServiceAction(".service_test_notify");
        }
    }

    void sendServiceAction(String suffix) {
        try {
            String pkg = getPackageName();
            Intent intent = new Intent().setClassName(this, pkg + ".app.TermuxService").setAction(pkg + suffix);
            startForegroundService(intent);
        } catch (Throwable ignored) {
        }
    }

    void applyNativeTheme(String mode) {
        boolean light = "light".equals(mode);
        int bg = light ? Color.parseColor("#F6F6F3") : ("amoled".equals(mode) ? Color.BLACK : Color.parseColor("#08080A"));
        try {
            getWindow().setStatusBarColor(bg);
            getWindow().setNavigationBarColor(bg);
            if (this.web != null) {
                this.web.setBackgroundColor(bg);
            }
            if (this.nativeBrowser != null) {
                this.nativeBrowser.applyTheme(mode);
            }
            View decor = getWindow().getDecorView();
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsetsController ctrl = decor.getWindowInsetsController();
                if (ctrl != null) {
                    int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    ctrl.setSystemBarsAppearance(light ? mask : 0, mask);
                }
            } else {
                int vis = decor.getSystemUiVisibility();
                if (light) vis |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                else vis &= ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
                decor.setSystemUiVisibility(vis);
            }
        } catch (Throwable ignored) {
        }
    }

    public void beginVoice() {
        this.voiceCancelling = false;
        if ("cloud".equals(this.pendingVoiceMode) || "openrouter".equals(this.pendingVoiceMode)) {
            recordCloud();
        } else {
            startLocalSpeechRecognizer();
        }
    }

    private static String joinVoiceText(String base, String add) {
        String a = base == null ? "" : base.trim();
        String b = add == null ? "" : add.trim();
        if (a.isEmpty()) return b;
        if (b.isEmpty()) return a;
        if (b.matches("^[.,!?;:)\\]}].*")) return a + b;
        return a + " " + b;
    }

    private void appendVoiceAccumulated(String segment) {
        String clean = segment == null ? "" : segment.trim();
        if (clean.isEmpty()) return;
        String joined = joinVoiceText(this.voiceAccumulated.toString(), clean);
        this.voiceAccumulated.setLength(0);
        this.voiceAccumulated.append(joined);
    }

    private void clearVoiceTimers() {
        if (this.voiceRestartTask != null) {
            this.mainHandler.removeCallbacks(this.voiceRestartTask);
            this.voiceRestartTask = null;
        }
        if (this.voiceStopFallbackTask != null) {
            this.mainHandler.removeCallbacks(this.voiceStopFallbackTask);
            this.voiceStopFallbackTask = null;
        }
    }

    private void destroySpeechRecognizerQuietly() {
        if (this.speechRecognizer != null) {
            try {
                this.speechRecognizer.destroy();
            } catch (Exception ignored) {
            }
            this.speechRecognizer = null;
        }
    }

    private void finishLocalVoice(boolean commitText, String errorMsg) {
        clearVoiceTimers();
        this.voiceKeepListening = false;
        this.voiceSegmentActive = false;
        this.recording = false;
        String combined = joinVoiceText(this.voiceAccumulated.toString(), this.voiceLastPartial);
        this.voiceAccumulated.setLength(0);
        this.voiceLastPartial = "";
        destroySpeechRecognizerQuietly();
        boolean cancelled = this.voiceCancelling || !commitText;
        this.voiceCancelling = false;
        if (cancelled) {
            voice("idle", "");
        } else if (!combined.isEmpty()) {
            voice("text", combined);
        } else if (errorMsg != null && !errorMsg.isEmpty()) {
            voice("error", errorMsg);
        } else {
            voice("error", DeckStrings.t(this, "no_speech_detected"));
        }
    }

    private void scheduleNextSpeechSegment(long delayMs) {
        clearVoiceTimers();
        if (!this.voiceKeepListening || this.voiceCancelling || !foreground) {
            return;
        }
        this.voiceRestartTask = () -> {
            this.voiceRestartTask = null;
            if (this.voiceKeepListening && !this.voiceCancelling && foreground) {
                startLocalSpeechSegment();
            }
        };
        this.mainHandler.postDelayed(this.voiceRestartTask, delayMs);
    }

    private Intent buildSpeechIntent() {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, DeckStrings.bcp47(this, this.pendingVoiceLang));
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, VOICE_SPEECH_COMPLETE_SILENCE_MS);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, VOICE_SPEECH_POSSIBLE_SILENCE_MS);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, VOICE_SPEECH_MIN_LENGTH_MS);
        return intent;
    }

    void stopLocalSpeechOnUi() {
        if (this.recorder != null) {
            return;
        }
        if (this.voiceRestartTask != null) {
            this.mainHandler.removeCallbacks(this.voiceRestartTask);
            this.voiceRestartTask = null;
        }
        if (this.speechRecognizer != null && this.voiceSegmentActive) {
            voice("transcribing", "");
            try {
                this.speechRecognizer.stopListening();
            } catch (Exception ignored) {
                finishLocalVoice(true, null);
                return;
            }
            if (this.voiceStopFallbackTask != null) {
                this.mainHandler.removeCallbacks(this.voiceStopFallbackTask);
            }
            this.voiceStopFallbackTask = () -> {
                this.voiceStopFallbackTask = null;
                if (this.recording || this.voiceSegmentActive || this.voiceAccumulated.length() > 0 || !this.voiceLastPartial.isEmpty()) {
                    finishLocalVoice(true, null);
                }
            };
            this.mainHandler.postDelayed(this.voiceStopFallbackTask, 1400L);
        } else if (this.recording || this.voiceAccumulated.length() > 0 || !this.voiceLastPartial.isEmpty()) {
            finishLocalVoice(true, null);
        }
    }

    void cancelLocalSpeechOnUi() {
        clearVoiceTimers();
        if (this.speechRecognizer != null) {
            try {
                this.speechRecognizer.cancel();
            } catch (Exception ignored) {
            }
        }
        finishLocalVoice(false, null);
    }

    private void startLocalSpeechRecognizer() {
        if (this.recording || this.transcribing) {
            return;
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            voice("error", DeckStrings.t(this, "no_speech_avail"));
            return;
        }
        clearVoiceTimers();
        this.voiceAccumulated.setLength(0);
        this.voiceLastPartial = "";
        this.voiceCancelling = false;
        this.voiceKeepListening = true;
        long now = SystemClock.elapsedRealtime();
        this.voiceStartedAt = now;
        this.voiceLastSpeechAt = now;
        this.recording = true;
        voice("recording", "");
        startLocalSpeechSegment();
    }

    private void startLocalSpeechSegment() {
        try {
            if (this.speechRecognizer == null) {
                this.speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this);
                this.speechRecognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle bundle) {
                        MainActivity.this.voiceSegmentActive = true;
                    }

                    @Override
                    public void onBeginningOfSpeech() {
                        MainActivity.this.voiceLastSpeechAt = SystemClock.elapsedRealtime();
                    }

                    @Override
                    public void onRmsChanged(float f) {
                        if (MainActivity.this.recording) {
                            MainActivity.this.voice("level", String.valueOf(Math.max(1, Math.min(12, (int) ((f + 2.0f) * 1.1f)))));
                        }
                    }

                    @Override
                    public void onBufferReceived(byte[] bArr) {
                    }

                    @Override
                    public void onEndOfSpeech() {
                        if (!MainActivity.this.voiceKeepListening && !MainActivity.this.voiceCancelling) {
                            MainActivity.this.voice("transcribing", "");
                        }
                    }

                    @Override
                    public void onError(int code) {
                        MainActivity.this.voiceSegmentActive = false;
                        if (MainActivity.this.voiceCancelling) {
                            MainActivity.this.finishLocalVoice(false, null);
                            return;
                        }
                        if (!MainActivity.this.voiceLastPartial.isEmpty()
                                && (code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                                    || code == SpeechRecognizer.ERROR_NO_MATCH
                                    || !MainActivity.this.voiceKeepListening)) {
                            MainActivity.this.appendVoiceAccumulated(MainActivity.this.voiceLastPartial);
                            MainActivity.this.voiceLastPartial = "";
                        }
                        long now = SystemClock.elapsedRealtime();
                        if (MainActivity.this.voiceKeepListening) {
                            boolean recoverable = code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                                    || code == SpeechRecognizer.ERROR_NO_MATCH
                                    || code == SpeechRecognizer.ERROR_RECOGNIZER_BUSY;
                            if (recoverable) {
                                boolean timedOut = (now - MainActivity.this.voiceStartedAt >= VOICE_MAX_DURATION_MS)
                                        || (now - MainActivity.this.voiceLastSpeechAt >= VOICE_SILENCE_AUTO_STOP_MS);
                                if (timedOut) {
                                    MainActivity.this.finishLocalVoice(true, DeckStrings.t(MainActivity.this, "no_speech_detected"));
                                    return;
                                }
                                if (code == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
                                    MainActivity.this.destroySpeechRecognizerQuietly();
                                }
                                if (MainActivity.this.voiceAccumulated.length() > 0) {
                                    MainActivity.this.voice("partial", MainActivity.this.voiceAccumulated.toString());
                                }
                                MainActivity.this.scheduleNextSpeechSegment(code == SpeechRecognizer.ERROR_RECOGNIZER_BUSY ? 350L : 160L);
                                return;
                            }
                            if (MainActivity.this.voiceAccumulated.length() > 0) {
                                MainActivity.this.finishLocalVoice(true, null);
                            } else {
                                MainActivity.this.finishLocalVoice(true, DeckStrings.t(MainActivity.this, "speech_err_code", code));
                            }
                            return;
                        }
                        String msg = (code == SpeechRecognizer.ERROR_NO_MATCH || code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
                                ? DeckStrings.t(MainActivity.this, "no_speech_detected")
                                : DeckStrings.t(MainActivity.this, "speech_err_code", code);
                        MainActivity.this.finishLocalVoice(true, msg);
                    }

                    @Override
                    public void onResults(Bundle bundle) {
                        MainActivity.this.voiceSegmentActive = false;
                        ArrayList<String> list = bundle != null ? bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                        String seg = (list == null || list.isEmpty()) ? "" : list.get(0);
                        if (seg != null && !seg.trim().isEmpty()) {
                            MainActivity.this.appendVoiceAccumulated(seg);
                            MainActivity.this.voiceLastSpeechAt = SystemClock.elapsedRealtime();
                        } else if (!MainActivity.this.voiceLastPartial.isEmpty()) {
                            MainActivity.this.appendVoiceAccumulated(MainActivity.this.voiceLastPartial);
                        }
                        MainActivity.this.voiceLastPartial = "";
                        if (MainActivity.this.voiceCancelling) {
                            MainActivity.this.finishLocalVoice(false, null);
                            return;
                        }
                        long now = SystemClock.elapsedRealtime();
                        if (MainActivity.this.voiceKeepListening && (now - MainActivity.this.voiceStartedAt < VOICE_MAX_DURATION_MS)) {
                            if (MainActivity.this.voiceAccumulated.length() > 0) {
                                MainActivity.this.voice("partial", MainActivity.this.voiceAccumulated.toString());
                            }
                            MainActivity.this.scheduleNextSpeechSegment(120L);
                            return;
                        }
                        MainActivity.this.finishLocalVoice(true, null);
                    }

                    @Override
                    public void onPartialResults(Bundle bundle) {
                        if (MainActivity.this.voiceCancelling) {
                            return;
                        }
                        ArrayList<String> list = bundle != null ? bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                        if (list == null || list.isEmpty() || list.get(0) == null || list.get(0).trim().isEmpty()) {
                            return;
                        }
                        MainActivity.this.voiceLastSpeechAt = SystemClock.elapsedRealtime();
                        MainActivity.this.voiceLastPartial = list.get(0);
                        MainActivity.this.voice("partial", joinVoiceText(MainActivity.this.voiceAccumulated.toString(), MainActivity.this.voiceLastPartial));
                    }

                    @Override
                    public void onEvent(int i, Bundle bundle) {
                    }
                });
            }
            this.voiceSegmentActive = true;
            this.speechRecognizer.startListening(buildSpeechIntent());
        } catch (Exception e) {
            this.voiceSegmentActive = false;
            if (this.voiceAccumulated.length() > 0) {
                finishLocalVoice(true, null);
            } else {
                finishLocalVoice(true, DeckStrings.t(this, "speech_start_err"));
            }
        }
    }

    private void recordCloud() {
        if (this.recording || this.transcribing) {
            return;
        }
        this.voiceCancelling = false;
        this.voiceKeepListening = false;
        try {
            this.recorder = new AudioRecord(6, 16000, 16, 2, Math.max(4096, AudioRecord.getMinBufferSize(16000, 16, 2)));
            if (this.recorder.getState() != 1) {
                throw new Exception("Mic unavailable");
            }
            this.recorder.startRecording();
            this.recording = true;
            voice("recording", "");
            this.io.execute(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.recordAndTranscribe();
                }
            });
        } catch (Exception e) {
            if (this.recorder != null) {
                this.recorder.release();
            }
            this.recorder = null;
            voice("error", DeckStrings.t(this, "mic_start_err"));
        }
    }

    void recordAndTranscribe() {
        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        byte[] b = new byte[3200];
        long start = SystemClock.elapsedRealtime();
        try {
            while (this.recording && SystemClock.elapsedRealtime() - start < 180000) {
                int n = this.recorder.read(b, 0, b.length);
                if (n < 0) throw new Exception("Mic read error");
                if (n > 0) {
                    pcm.write(b, 0, n);
                    int peak = 0;
                    for (int i = 0; i + 1 < n; i += 2) {
                        int sample = (short) ((b[i] & 255) | (b[i + 1] << 8));
                        peak = Math.max(peak, Math.abs(sample));
                    }
                    voice("level", String.valueOf(Math.min(12, 1 + peak / 1500)));
                }
            }
        } catch (Exception e) {
            voice("error", DeckStrings.t(this, "rec_interrupted"));
        } finally {
            this.recording = false;
            try {
                this.recorder.stop();
                this.recorder.release();
            } catch (Exception ignored) {
            }
            this.recorder = null;
        }
        if (this.voiceCancelling) {
            this.voiceCancelling = false;
            voice("idle", "");
            return;
        }
        if (pcm.size() < 6400) {
            voice("error", DeckStrings.t(this, "rec_too_short"));
            return;
        }
        this.transcribing = true;
        voice("transcribing", "");
        byte[] raw = pcm.toByteArray();
        ByteBuffer wav = ByteBuffer.allocate(44 + raw.length).order(ByteOrder.LITTLE_ENDIAN);
        wav.put(new byte[]{'R', 'I', 'F', 'F'}).putInt(36 + raw.length).put(new byte[]{'W', 'A', 'V', 'E', 'f', 'm', 't', ' '})
                .putInt(16).putShort((short) 1).putShort((short) 1).putInt(16000).putInt(32000).putShort((short) 2).putShort((short) 16)
                .put(new byte[]{'d', 'a', 't', 'a'}).putInt(raw.length).put(raw);
        HttpURLConnection conn = null;
        try {
            String langQ = (this.pendingVoiceLang != null && !this.pendingVoiceLang.isEmpty() && !"auto".equalsIgnoreCase(this.pendingVoiceLang))
                    ? "?lang=" + Uri.encode(this.pendingVoiceLang)
                    : "";
            conn = (HttpURLConnection) new URL(url() + "/api/transcribe" + langQ).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(95000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token());
            conn.setRequestProperty("Content-Type", "audio/wav");
            try (OutputStream out = conn.getOutputStream()) {
                out.write(wav.array());
            }
            int code = conn.getResponseCode();
            InputStream in = (code < 200 || code >= 300) ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            if (in != null) {
                try (InputStream stream = in) {
                    byte[] chunk = new byte[8192];
                    int n;
                    while ((n = stream.read(chunk)) != -1) body.write(chunk, 0, n);
                }
            }
            JSONObject json = new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8));
            if (code < 200 || code >= 300) throw new Exception(json.optString("error", "HTTP " + code));
            String text = json.optString("text", "");
            voice(text.isEmpty() ? "error" : "text", text.isEmpty() ? DeckStrings.t(this, "no_speech_detected") : text);
        } catch (Exception e) {
            voice("error", DeckStrings.t(this, "stt_failed", e.getMessage() == null ? "" : e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
            this.transcribing = false;
        }
    }

    public void launchMicBridge(final String str) {
        this.io.execute(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m30x3848271f(str);
            }
        });
    }

    /* synthetic */ void m30x3848271f(String str) {
        boolean z = this.micBridge != null && this.micBridge.ensureStarted();
        if (str == null) {
            str = "";
        }
        js("window.deckVoiceBridgeReady&&window.deckVoiceBridgeReady(" + JSONObject.quote(str) + "," + z + ")");
    }

    public void wakeEngineAndReconnect() {
        final String strUrl = url();
        this.io.execute(new Runnable() {
            @Override
            public final void run() {
                MainActivity.this.m39x1fbcda60(strUrl);
            }
        });
    }

    /* synthetic */ void m39x1fbcda60(final String str) {
        boolean zIsHealthy = isHealthy(str, 300);
        if (!zIsHealthy && startEngine(this)) {
            for (int i = 0; i < 60 && !zIsHealthy; i++) {
                try {
                    Thread.sleep(250L);
                    zIsHealthy = isHealthy(str, 300);
                } catch (InterruptedException e) {
                }
            }
        }
        if (zIsHealthy) {
            runOnUiThread(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.m38x1857a541(str);
                }
            });
            DeckWidget.request(this);
        } else {
            toast(DeckStrings.t(this, "service_start_failed"));
        }
    }

    /* synthetic */ void m38x1857a541(String str) {
        if (this.web != null) {
            String url = this.web.getUrl();
            if (url == null || !url.startsWith("http://deck.local")) {
                js("window.deckServiceReady&&window.deckServiceReady()");
            } else {
                this.web.loadUrl(str + "/");
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int i, String[] strArr, int[] iArr) {
        super.onRequestPermissionsResult(i, strArr, iArr);
        if (i == 40 && iArr.length > 0) {
            if (iArr[0] != 0) {
                voice("error", DeckStrings.t(this, "mic_denied"));
                return;
            } else {
                beginVoice();
                return;
            }
        }
        if (i == 42 && iArr.length > 0) {
            String str = this.pendingBridgeKey;
            this.pendingBridgeKey = null;
            if (iArr[0] != 0) {
                toast(DeckStrings.t(this, "mic_dict_denied"));
            } else {
                launchMicBridge(str);
            }
            return;
        }
        if (i == 43 && iArr.length > 0) {
            if (iArr[0] == 0) {
                sendServiceAction(".service_refresh_notify");
                toast(DeckStrings.t(this, "notify_enabled"));
            } else {
                toast(DeckStrings.t(this, "notify_denied"));
            }
            js("window.deckNotifyStateChanged&&window.deckNotifyStateChanged()");
        }
    }

    /* JADX WARN: Code duplicated, block: B:18:0x0044  */
    @Override
    protected void onActivityResult(int i, int i2, Intent intent) {
        Uri[] uriArr;
        super.onActivityResult(i, i2, intent);
        if (i == 30 && this.chooser != null) {
            if (i2 == -1 && intent != null) {
                if (intent.getClipData() != null) {
                    ClipData clipData = intent.getClipData();
                    int itemCount = clipData.getItemCount();
                    uriArr = new Uri[itemCount];
                    for (int i3 = 0; i3 < itemCount; i3++) {
                        uriArr[i3] = clipData.getItemAt(i3).getUri();
                    }
                } else if (intent.getData() != null) {
                    uriArr = new Uri[]{intent.getData()};
                } else {
                    uriArr = null;
                }
            } else {
                uriArr = null;
            }
            this.chooser.onReceiveValue(uriArr);
            this.chooser = null;
        }
        if (i == 32 && this.browserChooser != null) {
            if (i2 == -1 && intent != null) {
                if (intent.getClipData() != null) {
                    ClipData clipData = intent.getClipData();
                    int itemCount = clipData.getItemCount();
                    uriArr = new Uri[itemCount];
                    for (int i3 = 0; i3 < itemCount; i3++) {
                        uriArr[i3] = clipData.getItemAt(i3).getUri();
                    }
                } else if (intent.getData() != null) {
                    uriArr = new Uri[]{intent.getData()};
                } else {
                    uriArr = null;
                }
            } else {
                uriArr = null;
            }
            this.browserChooser.onReceiveValue(uriArr);
            this.browserChooser = null;
        }
        if (i == 31 && i2 == -1 && this.captureFile != null) {
            final File file = this.captureFile;
            this.io.execute(new Runnable() {
                @Override
                public final void run() {
                    MainActivity.this.m31x8d89ca24(file);
                }
            });
        }
    }

    /* synthetic */ void m31x8d89ca24(File file) {
        try {
            BitmapFactory.Options options = new BitmapFactory.Options();
            int i = 1;
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getPath(), options);
            while (Math.max(options.outWidth, options.outHeight) / i > 2200) {
                i *= 2;
            }
            options.inJustDecodeBounds = false;
            options.inSampleSize = i;
            Bitmap bitmapDecodeFile = BitmapFactory.decodeFile(file.getPath(), options);
            if (bitmapDecodeFile == null) {
                throw new Exception();
            }
            ByteArrayOutputStream byteArrayOutputStream = new ByteArrayOutputStream();
            bitmapDecodeFile.compress(Bitmap.CompressFormat.JPEG, 88, byteArrayOutputStream);
            bitmapDecodeFile.recycle();
            js("window.deckCapture(" + JSONObject.quote(Base64.encodeToString(byteArrayOutputStream.toByteArray(), 2)) + ")");
        } catch (Exception e) {
            toast(DeckStrings.t(this, "photo_load_err"));
        }
    }

    void enqueueExternalDownload(final String dlUrl, final String userAgent, final String contentDisposition, final String mimeType) {
        if (dlUrl == null || (!dlUrl.startsWith("http://") && !dlUrl.startsWith("https://"))) {
            open(dlUrl);
            return;
        }
        runOnUiThread(() -> {
            try {
                String filename = URLUtil.guessFileName(dlUrl, contentDisposition, mimeType);
                if (filename == null || filename.isEmpty()) filename = "download";
                filename = filename.replaceAll("[^\\p{L}\\p{N}._ -]", "_");
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(dlUrl));
                String cookies = CookieManager.getInstance().getCookie(dlUrl);
                if (cookies != null && !cookies.isEmpty()) req.addRequestHeader("Cookie", cookies);
                if (userAgent != null && !userAgent.isEmpty()) req.addRequestHeader("User-Agent", userAgent);
                if (mimeType != null && !mimeType.isEmpty()) req.setMimeType(mimeType);
                req.setTitle(filename);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) dm.enqueue(req);
                toast(DeckStrings.t(this, "download_started"));
            } catch (Exception e) {
                toast(DeckStrings.t(this, "download_failed"));
            }
        });
    }

    @Override
    public void onBackPressed() {
        if (this.nativeBrowser != null && this.nativeBrowser.handleBackPressed()) {
            return;
        }
        this.web.evaluateJavascript("window.deckBack?window.deckBack():false", new ValueCallback() {
            @Override
            public final void onReceiveValue(Object obj) {
                MainActivity.this.m32lambda$onBackPressed$15$deprivatagentendecklocalMainActivity((String) obj);
            }
        });
    }

    /* synthetic */ void m32lambda$onBackPressed$15$deprivatagentendecklocalMainActivity(String str) {
        if (!"true".equals(str)) {
            moveTaskToBack(true);
        }
    }

    @Override
    protected void onStop() {
        foreground = false;
        this.voiceKeepListening = false;
        this.voiceSegmentActive = false;
        this.recording = false;
        clearVoiceTimers();
        this.voiceAccumulated.setLength(0);
        this.voiceLastPartial = "";
        if (this.speechRecognizer != null) {
            try {
                this.speechRecognizer.cancel();
            } catch (Exception e) {
            }
        }
        if (this.nativeBrowser != null) {
            this.nativeBrowser.onHostStop();
        }
        DeckWidget.request(this);
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        this.recording = false;
        if (this.browserBridge != null) {
            this.browserBridge.stop();
            this.browserBridge = null;
        }
        if (this.browserChooser != null) {
            this.browserChooser.onReceiveValue(null);
            this.browserChooser = null;
        }
        if (this.nativeBrowser != null) {
            this.nativeBrowser.destroy();
            this.nativeBrowser = null;
        }
        if (this.micBridge != null) {
            this.micBridge.stop();
            this.micBridge = null;
        }
        if (this.speechRecognizer != null) {
            try {
                this.speechRecognizer.destroy();
            } catch (Exception e) {
            }
            this.speechRecognizer = null;
        }
        if (this.chooser != null) {
            this.chooser.onReceiveValue(null);
        }
        if (this.web != null) {
            this.web.removeJavascriptInterface("Android");
            this.web.destroy();
            this.web = null;
        }
        this.io.shutdown();
        super.onDestroy();
    }
}
