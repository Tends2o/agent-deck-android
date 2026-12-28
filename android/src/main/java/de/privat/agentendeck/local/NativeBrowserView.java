package de.privat.agentendeck.local;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ClipDrawable;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ValueCallback;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;
import org.mozilla.geckoview.AllowOrDeny;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoRuntimeSettings;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSessionSettings;
import org.mozilla.geckoview.GeckoView;
import org.mozilla.geckoview.WebExtension;
import org.mozilla.geckoview.WebResponse;

/**
 * Multi-tab Mozilla GeckoView (Firefox engine) browser embedded in MainActivity
 * with built-in WebExtension bridge and direct loopback automation support for deck-browser.
 */
public final class NativeBrowserView extends FrameLayout {

    interface Host {
        Activity activity();
        void onStatusChanged(JSONObject status);
        void onFullscreenChanged(boolean fullscreen);
        void onOpenExternalUrl(String url);
        void onRequestFileChooser(ValueCallback<Uri[]> callback);
        void onDownloadRequested(String url, String userAgent, String contentDisposition, String mimeType);
        void onHaptic();
        GeckoResult<Intent> onStartIntentSenderForResult(PendingIntent intent);
    }

    static final class ApiError extends Exception {
        final int httpStatus;
        final String code;

        ApiError(int httpStatus, String code, String message) {
            super(message);
            this.httpStatus = httpStatus;
            this.code = code;
        }
    }

    private static final String EXT_ID = "deck-browser@agdeck.local";
    private static final String EXT_LOCATION = "resource://android/assets/deck_ext/";
    private static final String EXT_NATIVE_APP = "deckBrowser";

    private static final Pattern CHECKOUT_RE = Pattern.compile(
            "\\b(kostenpflichtig\\s+bestellen|zahlungspflichtig\\s+bestellen|verbindlich\\s+bestellen|"
            + "jetzt\\s+kaufen|kauf\\s+abschlie(?:ß|ss)en|bestellung\\s+(?:abschicken|absenden|aufgeben)|"
            + "jetzt\\s+bezahlen|sofort[-\\s]kaufen\\s+best[aä]tigen|place\\s+(?:your\\s+)?order|"
            + "buy\\s+it\\s+now|confirm\\s+and\\s+pay|pay\\s+now|complete\\s+purchase)\\b",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    private static final int MAX_TABS = 12;

    // Process-wide GeckoRuntime singleton (GeckoView permits only one GeckoRuntime per process)
    private static GeckoRuntime sRuntime;
    private static volatile WebExtension sBuiltInExt;
    private static volatile CompletableFuture<WebExtension> sExtFuture;

    private static final class BrowserTab {
        final String id;
        final GeckoSession session;
        final Object portLock = new Object();
        final ConcurrentHashMap<Integer, CompletableFuture<JSONObject>> pendingRpc = new ConcurrentHashMap<>();
        volatile WebExtension.Port port;
        volatile boolean extAttached;
        volatile String url = "about:blank";
        volatile String title = "";
        volatile boolean loading;
        volatile boolean loadedOnce;
        volatile boolean canGoBack;
        volatile boolean canGoForward;
        volatile int loadSeq;

        BrowserTab(String id, GeckoSession session) {
            this.id = id;
            this.session = session;
        }

        void attachPort(WebExtension.Port p) {
            synchronized (portLock) {
                this.port = p;
                p.setDelegate(new WebExtension.PortDelegate() {
                    @Override
                    public void onPortMessage(Object message, WebExtension.Port srcPort) {
                        try {
                            JSONObject reply = (message instanceof JSONObject)
                                    ? (JSONObject) message
                                    : new JSONObject(String.valueOf(message));
                            int reqId = reply.optInt("id", -1);
                            CompletableFuture<JSONObject> fut = pendingRpc.remove(reqId);
                            if (fut != null) fut.complete(reply);
                        } catch (Throwable ignored) {}
                    }

                    @Override
                    public void onDisconnect(WebExtension.Port srcPort) {
                        synchronized (portLock) {
                            if (port == srcPort) {
                                port = null;
                            }
                            portLock.notifyAll();
                        }
                        Exception err = new IllegalStateException("Bridge-Port getrennt (Navigation/Reload).");
                        for (Map.Entry<Integer, CompletableFuture<JSONObject>> e : pendingRpc.entrySet()) {
                            CompletableFuture<JSONObject> fut = pendingRpc.remove(e.getKey());
                            if (fut != null) fut.completeExceptionally(err);
                        }
                    }
                });
                portLock.notifyAll();
            }
        }

        void failAllPending(String reason) {
            synchronized (portLock) {
                port = null;
                portLock.notifyAll();
            }
            Exception err = new IllegalStateException(reason);
            for (Map.Entry<Integer, CompletableFuture<JSONObject>> e : pendingRpc.entrySet()) {
                CompletableFuture<JSONObject> fut = pendingRpc.remove(e.getKey());
                if (fut != null) fut.completeExceptionally(err);
            }
        }
    }

    private final Host host;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Object opLock = new Object();
    private final Object waitMonitor = new Object();
    private final AtomicInteger tabSeq = new AtomicInteger(1);
    private final AtomicInteger rpcSeq = new AtomicInteger(1);
    private final AtomicInteger abortGen = new AtomicInteger(0);
    private final List<BrowserTab> tabs = new ArrayList<>();

    private volatile int activeIdx = -1;
    private volatile boolean initialized;
    private volatile String mode = "mobile";
    private volatile boolean fullscreen;
    private volatile boolean blocked;
    private volatile boolean agentBusy;
    private volatile String activeOp = "";
    private volatile boolean handoffActive;
    private volatile String handoffReason = "";
    private volatile long handoffAt;
    private volatile String lastError = "";
    private volatile String themeMode = "dark";
    private volatile boolean destroyed;
    private int lastDockLeft;
    private int lastDockTop;
    private int lastDockRight;
    private int lastDockBottom;

    // UI views
    private final LinearLayout mainColumn;
    private final LinearLayout toolbar;
    private final TextView btnBack;
    private final TextView btnFwd;
    private final TextView btnReload;
    private final EditText addrEdit;
    private final TextView btnTabs;
    private final TextView btnMode;
    private final TextView btnFs;
    private final ProgressBar progressBar;
    private final LinearLayout statusBanner;
    private final TextView bannerLabel;
    private final TextView bannerResumeBtn;
    private final TextView bannerStopBtn;
    private final FrameLayout webContainer;
    private GeckoView geckoView;
    private final TextView emptyHint;
    private final LinearLayout tabOverlay;
    private final LinearLayout tabCard;
    private final TextView tabOverlayTitle;
    private final LinearLayout tabListLayout;
    private final TextView btnNewTab;
    private final TextView btnOpenExternal;
    private final TextView fsExitPill;

    private final Runnable saveRunnable = this::saveSessionStateNow;
    private int cBg = Color.parseColor("#08080A");
    private int cSurface = Color.parseColor("#111115");
    private int cField = Color.parseColor("#18181F");
    private int cBorder = Color.parseColor("#2A2A34");
    private int cInk = Color.parseColor("#F2F2F0");
    private int cMuted = Color.parseColor("#8A8A96");
    private int cAccent = Color.parseColor("#14B8A6");
    private int cDanger = Color.parseColor("#DC2626");

    NativeBrowserView(Context ctx, Host host) {
        super(ctx);
        this.host = host;
        setVisibility(View.INVISIBLE);
        setClickable(true);
        setDescendantFocusability(FOCUS_BLOCK_DESCENDANTS);
        setBackgroundColor(cBg);

        mainColumn = new LinearLayout(ctx);
        mainColumn.setOrientation(LinearLayout.VERTICAL);
        addView(mainColumn, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 1. Toolbar (44dp)
        toolbar = new LinearLayout(ctx);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(6), dp(4), dp(6), dp(4));
        mainColumn.addView(toolbar, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(44)));

        btnBack = makeNavButton("←", v -> onUiBack());
        btnFwd = makeNavButton("→", v -> onUiForward());
        btnReload = makeNavButton("↻", v -> onUiReloadStop());
        toolbar.addView(btnBack);
        toolbar.addView(btnFwd);
        toolbar.addView(btnReload);

        addrEdit = new EditText(ctx);
        addrEdit.setSingleLine(true);
        addrEdit.setMaxLines(1);
        addrEdit.setEllipsize(TextUtils.TruncateAt.END);
        addrEdit.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        addrEdit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addrEdit.setImeOptions(EditorInfo.IME_ACTION_GO);
        addrEdit.setSelectAllOnFocus(true);
        addrEdit.setPadding(dp(10), dp(4), dp(10), dp(4));
        addrEdit.setOnEditorActionListener((tv, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE
                    || actionId == EditorInfo.IME_ACTION_SEARCH
                    || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                submitAddressBar();
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams addrLp = new LinearLayout.LayoutParams(0, dp(32), 1.0f);
        addrLp.setMargins(dp(4), 0, dp(4), 0);
        toolbar.addView(addrEdit, addrLp);

        btnTabs = makeNavButton("1", v -> toggleTabOverlay());
        btnTabs.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        btnTabs.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        btnMode = makeNavButton("📱", v -> toggleModeFromUi());
        btnMode.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        btnFs = makeNavButton("⛶", v -> setFullscreen(!fullscreen));
        toolbar.addView(btnTabs);
        toolbar.addView(btnMode);
        toolbar.addView(btnFs);

        // 2. Loading Progress Bar (2dp)
        progressBar = new ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setVisibility(View.GONE);
        mainColumn.addView(progressBar, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(2)));

        // 3. Agent / Handoff / Blocked Banner
        statusBanner = new LinearLayout(ctx);
        statusBanner.setOrientation(LinearLayout.HORIZONTAL);
        statusBanner.setGravity(Gravity.CENTER_VERTICAL);
        statusBanner.setPadding(dp(10), dp(6), dp(8), dp(6));
        statusBanner.setVisibility(View.GONE);
        mainColumn.addView(statusBanner, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        bannerLabel = new TextView(ctx);
        bannerLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        bannerLabel.setTypeface(Typeface.DEFAULT_BOLD);
        bannerLabel.setMaxLines(2);
        bannerLabel.setEllipsize(TextUtils.TruncateAt.END);
        statusBanner.addView(bannerLabel, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1.0f));

        bannerResumeBtn = makePillButton("", v -> resumeFromUser());
        bannerResumeBtn.setVisibility(View.GONE);
        LinearLayout.LayoutParams resLp = new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, dp(30));
        resLp.leftMargin = dp(6);
        statusBanner.addView(bannerResumeBtn, resLp);

        bannerStopBtn = makePillButton("", v -> emergencyStop());
        bannerStopBtn.setVisibility(View.GONE);
        LinearLayout.LayoutParams stopLp = new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, dp(30));
        stopLp.leftMargin = dp(6);
        statusBanner.addView(bannerStopBtn, stopLp);

        // 4. Web Container (GeckoView is added lazily in ensureInitializedOnUi)
        webContainer = new FrameLayout(ctx);
        mainColumn.addView(webContainer, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1.0f));

        emptyHint = new TextView(ctx);
        emptyHint.setGravity(Gravity.CENTER);
        emptyHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        emptyHint.setPadding(dp(28), dp(28), dp(28), dp(28));
        webContainer.addView(emptyHint, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 5. Floating Fullscreen Exit Pill (top-right inside webContainer)
        fsExitPill = new TextView(ctx);
        fsExitPill.setText("⤡");
        fsExitPill.setGravity(Gravity.CENTER);
        fsExitPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        fsExitPill.setTypeface(Typeface.DEFAULT_BOLD);
        fsExitPill.setTextColor(Color.WHITE);
        fsExitPill.setVisibility(View.GONE);
        fsExitPill.setOnClickListener(v -> {
            host.onHaptic();
            setFullscreen(false);
        });
        LayoutParams fsLp = new LayoutParams(dp(36), dp(36), Gravity.TOP | Gravity.END);
        fsLp.setMargins(dp(10), dp(10), dp(10), dp(10));
        webContainer.addView(fsExitPill, fsLp);

        // 6. Tab Switcher Overlay
        tabOverlay = new LinearLayout(ctx);
        tabOverlay.setOrientation(LinearLayout.VERTICAL);
        tabOverlay.setGravity(Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        tabOverlay.setBackgroundColor(Color.parseColor("#B3000000"));
        tabOverlay.setPadding(dp(14), dp(48), dp(14), dp(18));
        tabOverlay.setVisibility(View.GONE);
        tabOverlay.setClickable(true);
        tabOverlay.setOnClickListener(v -> hideTabOverlay());
        addView(tabOverlay, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        tabCard = new LinearLayout(ctx);
        tabCard.setOrientation(LinearLayout.VERTICAL);
        tabCard.setPadding(dp(12), dp(12), dp(12), dp(12));
        tabCard.setClickable(true);
        tabOverlay.addView(tabCard, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        tabOverlayTitle = new TextView(ctx);
        tabOverlayTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        tabOverlayTitle.setTypeface(Typeface.DEFAULT_BOLD);
        tabOverlayTitle.setPadding(dp(4), 0, dp(4), dp(8));
        tabCard.addView(tabOverlayTitle);

        ScrollView tabScroll = new ScrollView(ctx);
        tabListLayout = new LinearLayout(ctx);
        tabListLayout.setOrientation(LinearLayout.VERTICAL);
        tabScroll.addView(tabListLayout);
        LinearLayout.LayoutParams scrollLp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tabScroll.setLayoutParams(scrollLp);
        tabCard.addView(tabScroll);

        LinearLayout tabActions = new LinearLayout(ctx);
        tabActions.setOrientation(LinearLayout.HORIZONTAL);
        tabActions.setPadding(0, dp(10), 0, 0);
        tabCard.addView(tabActions, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        btnNewTab = makePillButton("", v -> {
            hideTabOverlay();
            host.onHaptic();
            createAndSwitchTab("about:blank");
            addrEdit.requestFocus();
        });
        LinearLayout.LayoutParams ntLp = new LinearLayout.LayoutParams(0, dp(36), 1.0f);
        ntLp.rightMargin = dp(6);
        tabActions.addView(btnNewTab, ntLp);

        btnOpenExternal = makePillButton("", v -> {
            hideTabOverlay();
            BrowserTab t = activeTab();
            if (t != null && isHttpUrl(t.url)) host.onOpenExternalUrl(t.url);
        });
        LinearLayout.LayoutParams extLp = new LinearLayout.LayoutParams(0, dp(36), 1.0f);
        extLp.leftMargin = dp(6);
        tabActions.addView(btnOpenExternal, extLp);

        applyTheme(themeMode);
        applyLanguage();
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private TextView makeNavButton(String text, OnClickListener listener) {
        TextView tv = new TextView(getContext());
        tv.setText(text);
        tv.setGravity(Gravity.CENTER);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        tv.setPadding(dp(4), 0, dp(4), 0);
        tv.setMinimumWidth(dp(32));
        tv.setLayoutParams(new LinearLayout.LayoutParams(dp(34), dp(34)));
        tv.setOnClickListener(listener);
        return tv;
    }

    private TextView makePillButton(String text, OnClickListener listener) {
        TextView tv = new TextView(getContext());
        tv.setText(text);
        tv.setGravity(Gravity.CENTER);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(dp(10), dp(4), dp(10), dp(4));
        tv.setOnClickListener(listener);
        return tv;
    }

    private static GradientDrawable makeRectBg(int fill, int stroke, int radiusPx, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0) d.setStroke(strokePx, stroke);
        return d;
    }

    private static int preferredColorSchemeFor(String modeName) {
        return "light".equals(modeName)
                ? GeckoRuntimeSettings.COLOR_SCHEME_LIGHT
                : GeckoRuntimeSettings.COLOR_SCHEME_DARK;
    }

    void applyTheme(String modeName) {
        this.themeMode = modeName == null ? "dark" : modeName;
        boolean light = "light".equals(this.themeMode);
        boolean amoled = "amoled".equals(this.themeMode);
        cBg = light ? Color.parseColor("#F6F6F3") : (amoled ? Color.BLACK : Color.parseColor("#08080A"));
        cSurface = light ? Color.parseColor("#ECECE7") : (amoled ? Color.parseColor("#0B0B0D") : Color.parseColor("#111115"));
        cField = light ? Color.WHITE : (amoled ? Color.parseColor("#151519") : Color.parseColor("#191920"));
        cBorder = light ? Color.parseColor("#D4D4CE") : Color.parseColor("#2A2A35");
        cInk = light ? Color.parseColor("#141416") : Color.parseColor("#F2F2F0");
        cMuted = light ? Color.parseColor("#6B6B74") : Color.parseColor("#8E8E99");

        Runnable apply = () -> {
            setBackgroundColor(cBg);
            toolbar.setBackgroundColor(cSurface);
            for (TextView tv : new TextView[]{btnBack, btnFwd, btnReload, btnMode, btnFs}) {
                tv.setTextColor(cInk);
            }
            btnTabs.setTextColor(cInk);
            btnTabs.setBackground(makeRectBg(cField, cBorder, dp(6), dp(1)));
            addrEdit.setTextColor(cInk);
            addrEdit.setHintTextColor(cMuted);
            addrEdit.setBackground(makeRectBg(cField, cBorder, dp(8), dp(1)));
            emptyHint.setTextColor(cMuted);
            emptyHint.setBackgroundColor(cBg);

            if (geckoView != null) {
                geckoView.coverUntilFirstPaint(cBg);
            }
            if (sRuntime != null) {
                try {
                    sRuntime.getSettings().setPreferredColorScheme(preferredColorSchemeFor(this.themeMode));
                } catch (Throwable ignored) {}
            }

            LayerDrawable progressDrawable = new LayerDrawable(new Drawable[]{
                    new ColorDrawable(Color.TRANSPARENT),
                    new ClipDrawable(new ColorDrawable(cAccent), Gravity.START, ClipDrawable.HORIZONTAL)
            });
            progressDrawable.setId(0, android.R.id.background);
            progressDrawable.setId(1, android.R.id.progress);
            progressBar.setProgressDrawable(progressDrawable);

            fsExitPill.setBackground(makeRectBg(Color.parseColor("#CC141418"), Color.parseColor("#44FFFFFF"), dp(18), dp(1)));
            fsExitPill.setContentDescription(t("br_exit_fs"));

            tabCard.setBackground(makeRectBg(cSurface, cBorder, dp(12), dp(1)));
            tabOverlayTitle.setTextColor(cInk);
            btnNewTab.setTextColor(Color.WHITE);
            btnNewTab.setBackground(makeRectBg(cAccent, 0, dp(8), 0));
            btnOpenExternal.setTextColor(cInk);
            btnOpenExternal.setBackground(makeRectBg(cField, cBorder, dp(8), dp(1)));

            updateUiBanner();
            refreshTabOverlayRows();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) apply.run();
        else ui.post(apply);
    }

    void applyLanguage() {
        Runnable apply = () -> {
            addrEdit.setHint(t("br_addr_hint"));
            emptyHint.setText(t("br_empty_hint"));
            tabOverlayTitle.setText(t("br_tabs_title"));
            btnNewTab.setText(t("br_new_tab"));
            btnOpenExternal.setText(t("br_open_external"));
            fsExitPill.setContentDescription(t("br_exit_fs"));
            bannerStopBtn.setText(t("br_stop"));
            updateUiBanner();
            refreshTabOverlayRows();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) apply.run();
        else ui.post(apply);
    }

    private String t(String key, Object... args) {
        return DeckStrings.t(getContext(), key, args);
    }

    void onHostConfigurationChanged(Configuration newConfig) {
        if (sRuntime != null && newConfig != null) {
            try { sRuntime.configurationChanged(newConfig); } catch (Throwable ignored) {}
        }
    }

    void setDockedBounds(boolean visible, int left, int top, int right, int bottom) {
        if (destroyed) return;
        boolean wasVisible = (getVisibility() == View.VISIBLE);
        if (!visible) {
            if (!wasVisible) return;
            if (findFocus() != null) {
                hideKeyboard();
                clearFocus();
            }
            setDescendantFocusability(FOCUS_BLOCK_DESCENDANTS);
            hideTabOverlay();
            setVisibility(View.INVISIBLE);
            return;
        }
        int nl = Math.max(0, left);
        int nt = Math.max(0, top);
        int nr = Math.max(0, right);
        int nb = Math.max(0, bottom);
        boolean boundsChanged = !wasVisible || nl != lastDockLeft || nt != lastDockTop
                || nr != lastDockRight || nb != lastDockBottom;
        lastDockLeft = nl;
        lastDockTop = nt;
        lastDockRight = nr;
        lastDockBottom = nb;
        ensureInitializedOnUi();
        if (!wasVisible) {
            setDescendantFocusability(FOCUS_AFTER_DESCENDANTS);
        }
        if (boundsChanged) {
            android.view.ViewGroup.LayoutParams cur = getLayoutParams();
            LayoutParams lp = (cur instanceof LayoutParams)
                    ? (LayoutParams) cur
                    : new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT);
            if (fullscreen) {
                lp.setMargins(0, 0, 0, 0);
            } else {
                lp.setMargins(nl, nt, nr, nb);
            }
            setLayoutParams(lp);
        }
        if (!wasVisible) {
            setVisibility(View.VISIBLE);
            bringToFront();
            updateUiToolbar();
        }
    }

    boolean isBrowserVisible() {
        return getVisibility() == View.VISIBLE;
    }

    void setFullscreen(boolean on) {
        Runnable apply = () -> {
            if (fullscreen == on) return;
            fullscreen = on;
            toolbar.setVisibility(on ? View.GONE : View.VISIBLE);
            fsExitPill.setVisibility(on ? View.VISIBLE : View.GONE);
            if (isBrowserVisible()) {
                LayoutParams lp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT);
                if (!on) {
                    lp.setMargins(lastDockLeft, lastDockTop, lastDockRight, lastDockBottom);
                }
                setLayoutParams(lp);
                bringToFront();
            }
            fsExitPill.bringToFront();
            host.onFullscreenChanged(on);
        };
        if (Looper.myLooper() == Looper.getMainLooper()) apply.run();
        else ui.post(apply);
    }

    boolean handleBackPressed() {
        if (!isBrowserVisible()) return false;
        if (tabOverlay.getVisibility() == View.VISIBLE) {
            hideTabOverlay();
            return true;
        }
        if (fullscreen) {
            setFullscreen(false);
            return true;
        }
        BrowserTab t = activeTab();
        if (t != null && t.canGoBack) {
            t.session.goBack();
            return true;
        }
        return false;
    }

    void loadUrlFromUiHost(String url) {
        ui.post(() -> {
            ensureInitializedOnUi();
            String norm = normalizeUserInputUrl(url);
            if (norm == null) return;
            BrowserTab t = activeTab();
            if (t == null) t = createAndSwitchTab("about:blank");
            t.url = norm;
            t.loading = !"about:blank".equals(norm);
            t.loadedOnce = true;
            t.session.loadUri(norm);
            updateUiToolbar();
        });
    }

    void onHostStop() {
        ui.removeCallbacks(saveRunnable);
        saveSessionStateNow();
        BrowserTab t = activeTab();
        if (t != null) {
            try { t.session.flushSessionState(); } catch (Throwable ignored) {}
        }
    }

    void destroy() {
        destroyed = true;
        ui.removeCallbacks(saveRunnable);
        saveSessionStateNow();
        abortGen.incrementAndGet();
        synchronized (waitMonitor) {
            waitMonitor.notifyAll();
        }
        Runnable cleanup = () -> {
            if (geckoView != null) {
                try { geckoView.releaseSession(); } catch (Throwable ignored) {}
                webContainer.removeView(geckoView);
                geckoView = null;
            }
            for (BrowserTab tab : tabs) {
                tab.failAllPending("Browser wurde beendet.");
                try { tab.session.close(); } catch (Throwable ignored) {}
            }
            tabs.clear();
            activeIdx = -1;
            if (sRuntime != null) {
                try { sRuntime.setActivityDelegate(null); } catch (Throwable ignored) {}
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) cleanup.run();
        else ui.post(cleanup);
    }

    // --- GeckoRuntime & Built-in WebExtension Management ---

    private GeckoRuntime ensureRuntimeOnUi() {
        if (sRuntime == null) {
            GeckoRuntimeSettings settings = new GeckoRuntimeSettings.Builder()
                    .javaScriptEnabled(true)
                    .webFontsEnabled(true)
                    .webManifest(true)
                    .loginAutofillEnabled(true)
                    .automaticFontSizeAdjustment(true)
                    .doubleTapZoomingEnabled(true)
                    .inputAutoZoomEnabled(true)
                    .consoleOutput(false)
                    .preferredColorScheme(preferredColorSchemeFor(this.themeMode))
                    .build();
            sRuntime = GeckoRuntime.create(getContext().getApplicationContext(), settings);
        } else {
            try {
                sRuntime.attachTo(getContext().getApplicationContext());
                sRuntime.getSettings().setPreferredColorScheme(preferredColorSchemeFor(this.themeMode));
            } catch (Throwable ignored) {}
        }
        sRuntime.setActivityDelegate(pendingIntent -> host.onStartIntentSenderForResult(pendingIntent));

        if (sBuiltInExt == null && (sExtFuture == null || sExtFuture.isCompletedExceptionally())) {
            CompletableFuture<WebExtension> fut = new CompletableFuture<>();
            sExtFuture = fut;
            sRuntime.getWebExtensionController()
                    .ensureBuiltIn(EXT_LOCATION, EXT_ID)
                    .accept(ext -> {
                        sBuiltInExt = ext;
                        fut.complete(ext);
                        ui.post(() -> {
                            for (BrowserTab t : tabs) {
                                attachExtensionToTabOnUi(t, ext);
                            }
                        });
                    }, err -> {
                        Throwable ex = err != null ? err : new RuntimeException("Built-in WebExtension konnte nicht geladen werden.");
                        lastError = String.valueOf(ex.getMessage());
                        fut.completeExceptionally(ex);
                    });
        }
        return sRuntime;
    }

    private void attachExtensionToTabOnUi(BrowserTab tab, WebExtension ext) {
        if (tab == null || ext == null || tab.extAttached) return;
        tab.extAttached = true;
        tab.session.getWebExtensionController().setMessageDelegate(ext, new WebExtension.MessageDelegate() {
            @Override
            public void onConnect(WebExtension.Port port) {
                if (port == null || port.sender == null || !port.sender.isTopLevel()) return;
                tab.attachPort(port);
            }
        }, EXT_NATIVE_APP);
    }

    private void awaitExtensionReady(int gen) throws ApiError {
        if (sBuiltInExt != null) return;
        CompletableFuture<WebExtension> fut = sExtFuture;
        if (fut == null) return;
        long deadline = SystemClock.uptimeMillis() + 10000L;
        while (!fut.isDone()) {
            assertAgentAllowed(gen);
            if (SystemClock.uptimeMillis() >= deadline) break;
            try {
                fut.get(150L, TimeUnit.MILLISECONDS);
                break;
            } catch (TimeoutException ignored) {
            } catch (Exception e) {
                break;
            }
        }
    }

    // --- Tab & GeckoSession Management (UI Thread) ---

    private void ensureInitializedOnUi() {
        if (initialized || destroyed) return;
        initialized = true;
        ensureRuntimeOnUi();

        geckoView = new GeckoView(getContext());
        geckoView.setViewBackend(GeckoView.BACKEND_TEXTURE_VIEW);
        geckoView.coverUntilFirstPaint(cBg);
        geckoView.setAutofillEnabled(true);
        geckoView.setActivityContextDelegate(host::activity);
        webContainer.addView(geckoView, 0, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        SessionState saved = loadSessionState();
        if (saved != null) {
            if ("desktop".equals(saved.mode) || "mobile".equals(saved.mode)) {
                this.mode = saved.mode;
            }
            for (String u : saved.urls) {
                if (tabs.size() >= MAX_TABS) break;
                BrowserTab t = createTabInternal(null, true);
                t.url = u;
            }
            if (!tabs.isEmpty()) {
                int idx = Math.max(0, Math.min(tabs.size() - 1, saved.activeIndex));
                switchToTabIndex(idx);
            }
        }
        if (tabs.isEmpty()) {
            createAndSwitchTab("about:blank");
        }
        updateUiToolbar();
    }

    private void loadUriWhenReadyOnUi(BrowserTab tab, String targetUrl) {
        if (tab == null || targetUrl == null || targetUrl.isEmpty() || "about:blank".equals(targetUrl)) return;
        tab.url = targetUrl;
        tab.loading = true;
        tab.loadedOnce = true;
        WebExtension ext = sBuiltInExt;
        CompletableFuture<WebExtension> extFut = sExtFuture;
        if (ext != null || extFut == null || extFut.isDone()) {
            if (ext != null) attachExtensionToTabOnUi(tab, ext);
            tab.session.loadUri(targetUrl);
        } else {
            extFut.whenComplete((loadedExt, err) -> ui.post(() -> {
                if (!destroyed && tabs.contains(tab) && targetUrl.equals(tab.url)) {
                    if (loadedExt != null) attachExtensionToTabOnUi(tab, loadedExt);
                    tab.session.loadUri(targetUrl);
                }
            }));
        }
    }

    private void ensureInitializedSync() {
        if (initialized || destroyed) return;
        runOnUiSync(this::ensureInitializedOnUi);
    }

    private BrowserTab activeTab() {
        int idx = activeIdx;
        return (idx >= 0 && idx < tabs.size()) ? tabs.get(idx) : null;
    }

    private BrowserTab createAndSwitchTab(String initialUrl) {
        BrowserTab t = createTabInternal(initialUrl, true);
        switchToTabIndex(tabs.size() - 1);
        scheduleSaveSession();
        emitStatus();
        return t;
    }

    private GeckoSessionSettings buildSessionSettings(String targetMode) {
        boolean desk = "desktop".equals(targetMode);
        return new GeckoSessionSettings.Builder()
                .usePrivateMode(false)
                .useTrackingProtection(false)
                .allowJavascript(true)
                .suspendMediaWhenInactive(true)
                .userAgentMode(desk ? GeckoSessionSettings.USER_AGENT_MODE_DESKTOP : GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
                .viewportMode(desk ? GeckoSessionSettings.VIEWPORT_MODE_DESKTOP : GeckoSessionSettings.VIEWPORT_MODE_MOBILE)
                .build();
    }

    private BrowserTab createTabInternal(String initialUrl, boolean openNow) {
        if (tabs.size() >= MAX_TABS) {
            int removeIdx = (activeIdx == 0) ? 1 : 0;
            if (removeIdx < tabs.size()) {
                closeTabAtIndex(removeIdx, false);
            }
        }
        String id = "t" + tabSeq.getAndIncrement();
        GeckoSession session = new GeckoSession(buildSessionSettings(this.mode));
        final BrowserTab tab = new BrowserTab(id, session);

        session.setNavigationDelegate(new GeckoSession.NavigationDelegate() {
            @Override
            public void onLocationChange(GeckoSession s, String url,
                    List<GeckoSession.PermissionDelegate.ContentPermission> perms, Boolean hasUserGesture) {
                if (url != null && !url.isEmpty()) {
                    tab.url = url;
                }
                scheduleSaveSession();
                if (tab == activeTab()) updateUiToolbar();
                refreshTabOverlayRows();
                emitStatus();
            }

            @Override
            public void onCanGoBack(GeckoSession s, boolean canGoBack) {
                tab.canGoBack = canGoBack;
                if (tab == activeTab()) updateUiToolbar();
                emitStatus();
            }

            @Override
            public void onCanGoForward(GeckoSession s, boolean canGoForward) {
                tab.canGoForward = canGoForward;
                if (tab == activeTab()) updateUiToolbar();
                emitStatus();
            }

            @Override
            public GeckoResult<AllowOrDeny> onLoadRequest(GeckoSession s, LoadRequest request) {
                if (request == null || request.uri == null) return GeckoResult.deny();
                Uri uri = Uri.parse(request.uri);
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if ("http".equals(scheme) || "https".equals(scheme) || "about".equals(scheme)
                        || "data".equals(scheme) || "blob".equals(scheme) || "javascript".equals(scheme)) {
                    return GeckoResult.allow();
                }
                if ("intent".equals(scheme)) {
                    String fallback = parseIntentFallbackUrl(request.uri);
                    if (fallback != null && isHttpUrl(fallback)) {
                        s.loadUri(fallback);
                    }
                    return GeckoResult.deny();
                }
                if ("mailto".equals(scheme) || "tel".equals(scheme) || "sms".equals(scheme)) {
                    host.onOpenExternalUrl(request.uri);
                    return GeckoResult.deny();
                }
                return GeckoResult.deny();
            }

            @Override
            public GeckoResult<GeckoSession> onNewSession(GeckoSession source, String uri) {
                // Must return an UNOPENED GeckoSession so GeckoView opens it and preserves window.opener
                BrowserTab child = createTabInternal(null, false);
                if (uri != null && !uri.isEmpty()) child.url = uri;
                child.loading = true;
                child.loadedOnce = true;
                switchToTabIndex(tabs.size() - 1);
                scheduleSaveSession();
                emitStatus();
                return GeckoResult.fromValue(child.session);
            }
        });

        session.setProgressDelegate(new GeckoSession.ProgressDelegate() {
            @Override
            public void onPageStart(GeckoSession s, String url) {
                if (url != null && !url.isEmpty()) tab.url = url;
                tab.loading = !"about:blank".equals(tab.url);
                tab.loadedOnce = true;
                if (tab == activeTab()) updateUiToolbar();
                emitStatus();
            }

            @Override
            public void onPageStop(GeckoSession s, boolean success) {
                tab.loading = false;
                tab.loadSeq++;
                synchronized (waitMonitor) {
                    waitMonitor.notifyAll();
                }
                scheduleSaveSession();
                if (tab == activeTab()) updateUiToolbar();
                refreshTabOverlayRows();
                emitStatus();
            }

            @Override
            public void onProgressChange(GeckoSession s, int progress) {
                if (tab == activeTab()) {
                    progressBar.setProgress(progress);
                    progressBar.setVisibility((progress > 0 && progress < 100) ? View.VISIBLE : View.GONE);
                }
            }
        });

        session.setContentDelegate(new GeckoSession.ContentDelegate() {
            @Override
            public void onTitleChange(GeckoSession s, String title) {
                if (title != null) tab.title = title;
                refreshTabOverlayRows();
                if (tab == activeTab()) emitStatus();
            }

            @Override
            public void onCloseRequest(GeckoSession s) {
                for (int i = 0; i < tabs.size(); i++) {
                    if (tabs.get(i).session == s) {
                        closeTabAtIndex(i, true);
                        break;
                    }
                }
            }

            @Override
            public void onFullScreen(GeckoSession s, boolean fullScreen) {
                setFullscreen(fullScreen);
            }

            @Override
            public void onExternalResponse(GeckoSession s, WebResponse response) {
                if (response == null || response.uri == null) return;
                String disp = headerIgnoreCase(response.headers, "content-disposition");
                String mime = headerIgnoreCase(response.headers, "content-type");
                if (mime != null && mime.contains(";")) mime = mime.substring(0, mime.indexOf(';')).trim();
                host.onDownloadRequested(response.uri, "", disp, mime);
            }

            @Override
            public void onCrash(GeckoSession s) {
                recoverSession(tab);
            }

            @Override
            public void onKill(GeckoSession s) {
                recoverSession(tab);
            }
        });

        session.setPermissionDelegate(new GeckoSession.PermissionDelegate() {
            @Override
            public GeckoResult<Integer> onContentPermissionRequest(GeckoSession s, ContentPermission perm) {
                if (perm == null) return GeckoResult.fromValue(ContentPermission.VALUE_DENY);
                if (perm.permission == PERMISSION_STORAGE_ACCESS
                        || perm.permission == PERMISSION_AUTOPLAY_INAUDIBLE
                        || perm.permission == PERMISSION_PERSISTENT_STORAGE
                        || perm.permission == PERMISSION_LOCAL_NETWORK_ACCESS) {
                    return GeckoResult.fromValue(ContentPermission.VALUE_ALLOW);
                }
                return GeckoResult.fromValue(ContentPermission.VALUE_DENY);
            }

            @Override
            public void onAndroidPermissionsRequest(GeckoSession s, String[] permissions, Callback callback) {
                if (callback != null) callback.reject();
            }
        });

        session.setPromptDelegate(new DeckPromptDelegate());

        WebExtension ext = sBuiltInExt;
        if (ext != null) {
            attachExtensionToTabOnUi(tab, ext);
        }

        if (openNow) {
            session.open(ensureRuntimeOnUi());
        }

        tabs.add(tab);
        if (openNow && initialUrl != null && !initialUrl.isEmpty() && !"about:blank".equals(initialUrl)) {
            loadUriWhenReadyOnUi(tab, initialUrl);
        }
        return tab;
    }

    private void recoverSession(BrowserTab tab) {
        if (destroyed || tab == null) return;
        tab.failAllPending("Content-Prozess neu gestartet.");
        ui.post(() -> {
            if (destroyed || !tabs.contains(tab)) return;
            try {
                if (!tab.session.isOpen()) {
                    tab.session.open(ensureRuntimeOnUi());
                }
                if (tab == activeTab() && geckoView != null) {
                    geckoView.setSession(tab.session);
                    tab.session.setActive(true);
                }
                if (isHttpUrl(tab.url)) {
                    tab.loading = true;
                    tab.session.loadUri(tab.url);
                }
            } catch (Throwable ignored) {}
        });
    }

    private static String headerIgnoreCase(Map<String, String> headers, String name) {
        if (headers == null || name == null) return "";
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) {
                return e.getValue() == null ? "" : e.getValue();
            }
        }
        return "";
    }

    private void switchToTabIndex(int idx) {
        if (idx < 0 || idx >= tabs.size()) return;
        BrowserTab prev = activeTab();
        BrowserTab next = tabs.get(idx);
        activeIdx = idx;

        if (prev != null && prev != next) {
            try { prev.session.setActive(false); } catch (Throwable ignored) {}
            if (sRuntime != null) {
                try { sRuntime.getWebExtensionController().setTabActive(prev.session, false); } catch (Throwable ignored) {}
            }
        }

        if (geckoView != null) {
            if (geckoView.getSession() != next.session) {
                geckoView.setSession(next.session);
            }
            geckoView.bringToFront();
        }
        try { next.session.setActive(true); } catch (Throwable ignored) {}
        if (sRuntime != null) {
            try { sRuntime.getWebExtensionController().setTabActive(next.session, true); } catch (Throwable ignored) {}
        }

        emptyHint.bringToFront();
        fsExitPill.bringToFront();

        if (isHttpUrl(next.url) && !next.loadedOnce && !next.loading) {
            loadUriWhenReadyOnUi(next, next.url);
        }
        updateUiToolbar();
        refreshTabOverlayRows();
        scheduleSaveSession();
    }

    private void closeTabAtIndex(int idx, boolean ensureOne) {
        if (idx < 0 || idx >= tabs.size()) return;
        BrowserTab removed = tabs.remove(idx);
        removed.failAllPending("Tab wurde geschlossen.");
        if (geckoView != null && geckoView.getSession() == removed.session) {
            try { geckoView.releaseSession(); } catch (Throwable ignored) {}
        }
        try { removed.session.close(); } catch (Throwable ignored) {}

        if (tabs.isEmpty()) {
            activeIdx = -1;
            if (ensureOne) createAndSwitchTab("about:blank");
        } else {
            int nextIdx = Math.min(activeIdx > idx ? activeIdx - 1 : activeIdx, tabs.size() - 1);
            if (nextIdx < 0) nextIdx = 0;
            activeIdx = -1;
            switchToTabIndex(nextIdx);
        }
        scheduleSaveSession();
        emitStatus();
    }

    // --- PromptDelegate (Alert / Confirm / Prompt / Select / File / Popup) ---

    private final class DeckPromptDelegate implements GeckoSession.PromptDelegate {
        private Activity readyActivity() {
            if (!isBrowserVisible()) return null;
            Activity act = host.activity();
            return (act != null && !act.isFinishing() && !act.isDestroyed()) ? act : null;
        }

        @Override
        public GeckoResult<PromptResponse> onAlertPrompt(GeckoSession s, AlertPrompt prompt) {
            Activity act = readyActivity();
            if (act == null) return GeckoResult.fromValue(prompt.dismiss());
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            new AlertDialog.Builder(act)
                    .setTitle(prompt.title != null && !prompt.title.isEmpty() ? prompt.title : "Hinweis")
                    .setMessage(prompt.message != null ? prompt.message : "")
                    .setPositiveButton(android.R.string.ok, (d, w) -> res.complete(prompt.dismiss()))
                    .setOnCancelListener(d -> res.complete(prompt.dismiss()))
                    .show();
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onButtonPrompt(GeckoSession s, ButtonPrompt prompt) {
            Activity act = readyActivity();
            if (act == null) return GeckoResult.fromValue(prompt.dismiss());
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            new AlertDialog.Builder(act)
                    .setTitle(prompt.title != null && !prompt.title.isEmpty() ? prompt.title : "Bestätigen")
                    .setMessage(prompt.message != null ? prompt.message : "")
                    .setPositiveButton(android.R.string.ok, (d, w) -> res.complete(prompt.confirm(ButtonPrompt.Type.POSITIVE)))
                    .setNegativeButton(android.R.string.cancel, (d, w) -> res.complete(prompt.confirm(ButtonPrompt.Type.NEGATIVE)))
                    .setOnCancelListener(d -> res.complete(prompt.dismiss()))
                    .show();
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onTextPrompt(GeckoSession s, TextPrompt prompt) {
            Activity act = readyActivity();
            if (act == null) return GeckoResult.fromValue(prompt.dismiss());
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            EditText input = new EditText(act);
            input.setText(prompt.defaultValue != null ? prompt.defaultValue : "");
            int pad = dp(16);
            FrameLayout box = new FrameLayout(act);
            box.setPadding(pad, dp(8), pad, 0);
            box.addView(input);
            new AlertDialog.Builder(act)
                    .setTitle(prompt.title != null && !prompt.title.isEmpty() ? prompt.title : "Eingabe")
                    .setMessage(prompt.message != null ? prompt.message : "")
                    .setView(box)
                    .setPositiveButton(android.R.string.ok, (d, w) -> res.complete(prompt.confirm(input.getText().toString())))
                    .setNegativeButton(android.R.string.cancel, (d, w) -> res.complete(prompt.dismiss()))
                    .setOnCancelListener(d -> res.complete(prompt.dismiss()))
                    .show();
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onBeforeUnloadPrompt(GeckoSession s, BeforeUnloadPrompt prompt) {
            Activity act = readyActivity();
            if (act == null) return GeckoResult.fromValue(prompt.confirm(AllowOrDeny.ALLOW));
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            new AlertDialog.Builder(act)
                    .setTitle(prompt.title != null && !prompt.title.isEmpty() ? prompt.title : "Seite verlassen?")
                    .setPositiveButton(android.R.string.ok, (d, w) -> res.complete(prompt.confirm(AllowOrDeny.ALLOW)))
                    .setNegativeButton(android.R.string.cancel, (d, w) -> res.complete(prompt.confirm(AllowOrDeny.DENY)))
                    .setOnCancelListener(d -> res.complete(prompt.confirm(AllowOrDeny.DENY)))
                    .show();
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onRepostConfirmPrompt(GeckoSession s, RepostConfirmPrompt prompt) {
            Activity act = readyActivity();
            if (act == null) return GeckoResult.fromValue(prompt.confirm(AllowOrDeny.DENY));
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            new AlertDialog.Builder(act)
                    .setTitle("Erneut senden?")
                    .setPositiveButton(android.R.string.ok, (d, w) -> res.complete(prompt.confirm(AllowOrDeny.ALLOW)))
                    .setNegativeButton(android.R.string.cancel, (d, w) -> res.complete(prompt.confirm(AllowOrDeny.DENY)))
                    .setOnCancelListener(d -> res.complete(prompt.confirm(AllowOrDeny.DENY)))
                    .show();
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onChoicePrompt(GeckoSession s, ChoicePrompt prompt) {
            Activity act = readyActivity();
            if (act == null || prompt.choices == null || prompt.choices.length == 0) {
                return GeckoResult.fromValue(prompt.dismiss());
            }
            List<ChoicePrompt.Choice> flat = new ArrayList<>();
            flattenChoices(prompt.choices, flat, "");
            if (flat.isEmpty()) return GeckoResult.fromValue(prompt.dismiss());

            String[] labels = new String[flat.size()];
            boolean[] checked = new boolean[flat.size()];
            int selectedIdx = -1;
            for (int i = 0; i < flat.size(); i++) {
                ChoicePrompt.Choice c = flat.get(i);
                labels[i] = c.label != null ? c.label : c.id;
                checked[i] = c.selected;
                if (c.selected && selectedIdx < 0) selectedIdx = i;
            }

            GeckoResult<PromptResponse> res = new GeckoResult<>();
            AlertDialog.Builder b = new AlertDialog.Builder(act);
            if (prompt.title != null && !prompt.title.isEmpty()) b.setTitle(prompt.title);
            if (prompt.type == ChoicePrompt.Type.MULTIPLE) {
                b.setMultiChoiceItems(labels, checked, (d, which, isChecked) -> checked[which] = isChecked)
                        .setPositiveButton(android.R.string.ok, (d, w) -> {
                            List<String> ids = new ArrayList<>();
                            for (int i = 0; i < flat.size(); i++) {
                                if (checked[i]) ids.add(flat.get(i).id);
                            }
                            res.complete(prompt.confirm(ids.toArray(new String[0])));
                        })
                        .setNegativeButton(android.R.string.cancel, (d, w) -> res.complete(prompt.dismiss()));
            } else {
                b.setSingleChoiceItems(labels, selectedIdx, (d, which) -> {
                    d.dismiss();
                    res.complete(prompt.confirm(flat.get(which)));
                });
            }
            b.setOnCancelListener(d -> res.complete(prompt.dismiss()));
            b.show();
            return res;
        }

        private void flattenChoices(ChoicePrompt.Choice[] src, List<ChoicePrompt.Choice> dst, String prefix) {
            if (src == null) return;
            for (ChoicePrompt.Choice c : src) {
                if (c == null || c.separator) continue;
                if (c.items != null && c.items.length > 0) {
                    flattenChoices(c.items, dst, (c.label != null ? c.label + " — " : prefix));
                } else if (!c.disabled) {
                    dst.add(c);
                }
            }
        }

        @Override
        public GeckoResult<PromptResponse> onFilePrompt(GeckoSession s, FilePrompt prompt) {
            GeckoResult<PromptResponse> res = new GeckoResult<>();
            host.onRequestFileChooser(uris -> {
                try {
                    if (uris == null || uris.length == 0) {
                        res.complete(prompt.dismiss());
                    } else if (prompt.type == FilePrompt.Type.SINGLE) {
                        res.complete(prompt.confirm(getContext(), uris[0]));
                    } else {
                        res.complete(prompt.confirm(getContext(), uris));
                    }
                } catch (Throwable t) {
                    res.complete(prompt.dismiss());
                }
            });
            return res;
        }

        @Override
        public GeckoResult<PromptResponse> onPopupPrompt(GeckoSession s, PopupPrompt prompt) {
            // Allow OAuth/SSO popups (Google Sign-In, etc.)
            return GeckoResult.fromValue(prompt.confirm(AllowOrDeny.ALLOW));
        }
    }

    // --- UI Actions ---

    private void submitAddressBar() {
        hideKeyboard();
        addrEdit.clearFocus();
        String raw = addrEdit.getText() == null ? "" : addrEdit.getText().toString().trim();
        String url = normalizeUserInputUrl(raw);
        if (url == null) return;
        BrowserTab t = activeTab();
        if (t == null) t = createAndSwitchTab("about:blank");
        t.url = url;
        t.loading = !"about:blank".equals(url);
        t.loadedOnce = true;
        t.session.loadUri(url);
        updateUiToolbar();
    }

    private void onUiBack() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t != null && t.canGoBack) t.session.goBack();
    }

    private void onUiForward() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t != null && t.canGoForward) t.session.goForward();
    }

    private void onUiReloadStop() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t == null) return;
        if (t.loading) t.session.stop();
        else if (isHttpUrl(t.url)) t.session.reload();
    }

    private void toggleModeFromUi() {
        host.onHaptic();
        String next = "desktop".equals(this.mode) ? "mobile" : "desktop";
        applyModeOnUi(next);
        BrowserTab t = activeTab();
        if (t != null && isHttpUrl(t.url)) t.session.reload();
        emitStatus();
    }

    private void applyModeOnUi(String nextMode) {
        this.mode = "desktop".equals(nextMode) ? "desktop" : "mobile";
        boolean desk = "desktop".equals(this.mode);
        int uaMode = desk ? GeckoSessionSettings.USER_AGENT_MODE_DESKTOP : GeckoSessionSettings.USER_AGENT_MODE_MOBILE;
        int vpMode = desk ? GeckoSessionSettings.VIEWPORT_MODE_DESKTOP : GeckoSessionSettings.VIEWPORT_MODE_MOBILE;
        for (BrowserTab tab : tabs) {
            GeckoSessionSettings st = tab.session.getSettings();
            st.setUserAgentMode(uaMode);
            st.setViewportMode(vpMode);
        }
        updateUiToolbar();
        scheduleSaveSession();
    }

    private void toggleTabOverlay() {
        host.onHaptic();
        if (tabOverlay.getVisibility() == View.VISIBLE) {
            hideTabOverlay();
        } else {
            hideKeyboard();
            refreshTabOverlayRows();
            tabOverlay.setVisibility(View.VISIBLE);
            tabOverlay.bringToFront();
        }
    }

    private void hideTabOverlay() {
        tabOverlay.setVisibility(View.GONE);
    }

    private void refreshTabOverlayRows() {
        tabListLayout.removeAllViews();
        for (int i = 0; i < tabs.size(); i++) {
            final int idx = i;
            BrowserTab t = tabs.get(i);
            boolean active = (i == activeIdx);
            LinearLayout row = new LinearLayout(getContext());
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(10), dp(8), dp(8), dp(8));
            row.setBackground(makeRectBg(active ? Color.parseColor("#2214B8A6") : cField,
                    active ? cAccent : cBorder, dp(8), dp(1)));
            LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            rlp.bottomMargin = dp(6);
            row.setLayoutParams(rlp);

            LinearLayout info = new LinearLayout(getContext());
            info.setOrientation(LinearLayout.VERTICAL);
            info.setOnClickListener(v -> {
                host.onHaptic();
                switchToTabIndex(idx);
                hideTabOverlay();
                emitStatus();
            });
            TextView titleView = new TextView(getContext());
            String titleStr = (t.title != null && !t.title.trim().isEmpty()) ? t.title.trim() : t("br_untitled");
            titleView.setText((i + 1) + ". " + titleStr);
            titleView.setTextColor(cInk);
            titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
            titleView.setTypeface(null, active ? Typeface.BOLD : Typeface.NORMAL);
            titleView.setSingleLine(true);
            titleView.setEllipsize(TextUtils.TruncateAt.END);
            info.addView(titleView);

            TextView urlView = new TextView(getContext());
            urlView.setText(t.url);
            urlView.setTextColor(cMuted);
            urlView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
            urlView.setSingleLine(true);
            urlView.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            info.addView(urlView);

            row.addView(info, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1.0f));

            TextView closeBtn = new TextView(getContext());
            closeBtn.setText("✕");
            closeBtn.setTextColor(cMuted);
            closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            closeBtn.setGravity(Gravity.CENTER);
            closeBtn.setOnClickListener(v -> {
                host.onHaptic();
                closeTabAtIndex(idx, true);
            });
            row.addView(closeBtn, new LinearLayout.LayoutParams(dp(34), dp(34)));

            tabListLayout.addView(row);
        }
    }

    private void updateUiToolbar() {
        Runnable apply = () -> {
            BrowserTab t = activeTab();
            boolean hasPage = t != null && isHttpUrl(t.url);
            emptyHint.setVisibility(hasPage ? View.GONE : View.VISIBLE);
            btnBack.setAlpha((t != null && t.canGoBack) ? 1.0f : 0.35f);
            btnFwd.setAlpha((t != null && t.canGoForward) ? 1.0f : 0.35f);
            btnReload.setText((t != null && t.loading) ? "✕" : "↻");
            btnTabs.setText(String.valueOf(Math.max(1, tabs.size())));
            btnMode.setText("desktop".equals(this.mode) ? "🖥" : "📱");
            if (!addrEdit.hasFocus()) {
                addrEdit.setText(hasPage ? t.url : "");
            }
            if (t == null || !t.loading) {
                progressBar.setVisibility(View.GONE);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) apply.run();
        else ui.post(apply);
    }

    private void updateUiBanner() {
        Runnable apply = () -> {
            if (blocked) {
                statusBanner.setVisibility(View.VISIBLE);
                statusBanner.setBackgroundColor(Color.parseColor("#3B1518"));
                bannerLabel.setText(t("br_blocked"));
                bannerLabel.setTextColor(Color.parseColor("#FECACA"));
                bannerResumeBtn.setText(t("br_allow_agent"));
                bannerResumeBtn.setBackground(makeRectBg(Color.parseColor("#0D9488"), 0, dp(6), 0));
                bannerResumeBtn.setTextColor(Color.WHITE);
                bannerResumeBtn.setVisibility(View.VISIBLE);
                bannerStopBtn.setVisibility(View.GONE);
            } else if (handoffActive) {
                statusBanner.setVisibility(View.VISIBLE);
                statusBanner.setBackgroundColor(Color.parseColor("#3A280A"));
                String reason = handoffReason == null ? "" : handoffReason;
                bannerLabel.setText(t("br_handoff_prefix", reason));
                bannerLabel.setTextColor(Color.parseColor("#FDE68A"));
                bannerResumeBtn.setText(t("br_resume"));
                bannerResumeBtn.setBackground(makeRectBg(Color.parseColor("#0D9488"), 0, dp(6), 0));
                bannerResumeBtn.setTextColor(Color.WHITE);
                bannerResumeBtn.setVisibility(View.VISIBLE);
                bannerStopBtn.setBackground(makeRectBg(cDanger, 0, dp(6), 0));
                bannerStopBtn.setTextColor(Color.WHITE);
                bannerStopBtn.setVisibility(View.VISIBLE);
            } else if (agentBusy) {
                statusBanner.setVisibility(View.VISIBLE);
                statusBanner.setBackgroundColor(Color.parseColor("#0C2B27"));
                bannerLabel.setText(t("br_agent_working", activeOp == null ? "" : activeOp));
                bannerLabel.setTextColor(Color.parseColor("#99F6E4"));
                bannerResumeBtn.setVisibility(View.GONE);
                bannerStopBtn.setBackground(makeRectBg(cDanger, 0, dp(6), 0));
                bannerStopBtn.setTextColor(Color.WHITE);
                bannerStopBtn.setVisibility(View.VISIBLE);
            } else {
                statusBanner.setVisibility(View.GONE);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) apply.run();
        else ui.post(apply);
    }

    private void hideKeyboard() {
        try {
            View focused = findFocus();
            if (focused == null) return;
            InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.hideSoftInputFromWindow(focused.getWindowToken(), 0);
        } catch (Throwable ignored) {}
    }

    // --- State Persistence (~/.config/agent-deck/native-browser-state.json) ---

    private File stateFile() {
        File dir = new File(Engine.home(getContext()), ".config/agent-deck");
        dir.mkdirs();
        return new File(dir, "native-browser-state.json");
    }

    private static final class SessionState {
        String mode = "mobile";
        int activeIndex = 0;
        final List<String> urls = new ArrayList<>();
    }

    private SessionState loadSessionState() {
        File f = stateFile();
        if (!f.isFile()) return null;
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[(int) Math.min(f.length(), 131072)];
            int n = in.read(buf);
            if (n <= 0) return null;
            JSONObject obj = new JSONObject(new String(buf, 0, n, StandardCharsets.UTF_8));
            SessionState st = new SessionState();
            st.mode = obj.optString("mode", "mobile");
            st.activeIndex = obj.optInt("activeIndex", 0);
            JSONArray arr = obj.optJSONArray("tabs");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String u = arr.optString(i, "");
                    if (isHttpUrl(u)) st.urls.add(u);
                }
            }
            return st;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void scheduleSaveSession() {
        ui.removeCallbacks(saveRunnable);
        ui.postDelayed(saveRunnable, 800L);
    }

    private void saveSessionStateNow() {
        if (!initialized) return;
        try {
            JSONArray arr = new JSONArray();
            int curIdx = activeIdx;
            int outIdx = 0;
            for (int i = 0; i < tabs.size(); i++) {
                String u = tabs.get(i).url;
                if (isHttpUrl(u)) {
                    if (i == curIdx) outIdx = arr.length();
                    arr.put(u);
                }
            }
            JSONObject obj = new JSONObject();
            obj.put("mode", this.mode);
            obj.put("activeIndex", outIdx);
            obj.put("tabs", arr);
            File f = stateFile();
            File tmp = new File(f.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
            tmp.renameTo(f);
        } catch (Throwable ignored) {}
    }

    // --- Safety Controls ---

    void emergencyStop() {
        blocked = true;
        handoffActive = false;
        handoffReason = "";
        abortGen.incrementAndGet();
        synchronized (waitMonitor) {
            waitMonitor.notifyAll();
        }
        updateUiBanner();
        emitStatus();
    }

    JSONObject resumeFromUser() {
        boolean wasHandoff = handoffActive;
        handoffActive = false;
        handoffReason = "";
        blocked = false;
        synchronized (waitMonitor) {
            waitMonitor.notifyAll();
        }
        updateUiBanner();
        emitStatus();
        try {
            JSONObject r = new JSONObject();
            r.put("ok", true);
            r.put("resumedHandoff", wasHandoff);
            r.put("status", getStatus());
            return r;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private void assertAgentAllowed(int gen) throws ApiError {
        if (destroyed) throw new ApiError(503, "NATIVE_BROWSER_OFFLINE", "Browser wurde beendet.");
        if (blocked || abortGen.get() != gen) {
            throw new ApiError(409, "ABORTED_BY_USER", "Steuerung wurde vom Nutzer gestoppt.");
        }
    }

    private void abortableSleep(long ms, int gen) throws ApiError {
        if (ms <= 0) {
            assertAgentAllowed(gen);
            return;
        }
        long deadline = SystemClock.uptimeMillis() + ms;
        synchronized (waitMonitor) {
            while (true) {
                assertAgentAllowed(gen);
                long rem = deadline - SystemClock.uptimeMillis();
                if (rem <= 0) break;
                try {
                    waitMonitor.wait(Math.min(rem, 500L));
                } catch (InterruptedException e) {
                    throw new ApiError(409, "ABORTED_BY_USER", "Steuerung unterbrochen.");
                }
            }
        }
    }

    @FunctionalInterface
    private interface AgentTask<T> {
        T run(int gen) throws ApiError;
    }

    private <T> T runSerialized(String opName, AgentTask<T> task) throws ApiError {
        if (blocked) {
            throw new ApiError(409, "ABORTED_BY_USER", "Steuerung gestoppt. Bitte im Browser-Tab „Agent erlauben“ antippen.");
        }
        synchronized (opLock) {
            if (blocked) {
                throw new ApiError(409, "ABORTED_BY_USER", "Steuerung gestoppt. Bitte im Browser-Tab „Agent erlauben“ antippen.");
            }
            int gen = abortGen.get();
            ensureInitializedSync();
            awaitExtensionReady(gen);
            agentBusy = true;
            activeOp = opName;
            updateUiBanner();
            emitStatus();
            try {
                T result = task.run(gen);
                lastError = "";
                return result;
            } catch (ApiError e) {
                lastError = e.getMessage();
                throw e;
            } finally {
                agentBusy = false;
                activeOp = "";
                updateUiBanner();
                emitStatus();
            }
        }
    }

    // --- Status JSON ---

    JSONObject getStatus() {
        JSONObject o = new JSONObject();
        try {
            BrowserTab t = activeTab();
            int wDp = Math.max(360, Math.round(webContainer.getWidth() / getResources().getDisplayMetrics().density));
            int hDp = Math.max(600, Math.round(webContainer.getHeight() / getResources().getDisplayMetrics().density));
            o.put("running", !destroyed);
            o.put("backend", "geckoview");
            o.put("nativeConnected", true);
            o.put("mode", mode);
            JSONObject vp = new JSONObject();
            vp.put("width", "desktop".equals(mode) ? Math.max(1024, wDp) : wDp);
            vp.put("height", hDp);
            o.put("viewport", vp);
            o.put("url", t != null ? t.url : "");
            o.put("title", t != null ? t.title : "");
            o.put("loading", t != null && t.loading);
            o.put("canGoBack", t != null && t.canGoBack);
            o.put("canGoForward", t != null && t.canGoForward);
            o.put("activeTabId", t != null ? t.id : "");
            o.put("tabsCount", tabs.size());
            o.put("blocked", blocked);
            o.put("agentBusy", agentBusy);
            o.put("activeOp", activeOp);
            o.put("handoffActive", handoffActive);
            o.put("handoffReason", handoffReason);
            o.put("handoffAt", handoffAt > 0 ? handoffAt : JSONObject.NULL);
            o.put("lastError", lastError);
        } catch (Exception ignored) {}
        return o;
    }

    private void emitStatus() {
        try {
            host.onStatusChanged(getStatus());
        } catch (Throwable ignored) {}
    }

    // --- CLI Commands ---

    JSONObject cmdStart(String requestedMode) throws ApiError {
        return runSerialized("start", gen -> {
            assertAgentAllowed(gen);
            if ("mobile".equals(requestedMode) || "desktop".equals(requestedMode)) {
                runOnUiSync(() -> applyModeOnUi(requestedMode));
            }
            return getStatus();
        });
    }

    JSONObject cmdGoto(String rawUrl, String waitMode) throws ApiError {
        String normalized = normalizeStrictUrl(rawUrl);
        String wait = (waitMode == null || waitMode.isEmpty()) ? "load" : waitMode;
        return runSerialized("goto", gen -> {
            assertAgentAllowed(gen);
            BrowserTab t = activeTab();
            if (t == null) {
                runOnUiSync(() -> createAndSwitchTab("about:blank"));
                t = activeTab();
            }
            final BrowserTab tab = t;
            final int startSeq = tab.loadSeq;
            runOnUiSync(() -> {
                WebExtension ext = sBuiltInExt;
                if (ext != null) attachExtensionToTabOnUi(tab, ext);
                tab.url = normalized;
                tab.loading = !"about:blank".equals(normalized);
                tab.loadedOnce = true;
                tab.session.loadUri(normalized);
                updateUiToolbar();
            });
            if (!"about:blank".equals(normalized)) {
                long deadline = SystemClock.uptimeMillis() + 25000L;
                while (SystemClock.uptimeMillis() < deadline) {
                    assertAgentAllowed(gen);
                    if (tab.loadSeq > startSeq && !tab.loading) {
                        break;
                    }
                    if ("dom".equals(wait) && tab.port != null) {
                        Object rs = callBridgeQuiet(tab, "readyState", null, 1500L, gen);
                        if ("interactive".equals(rs) || "complete".equals(rs)) break;
                    }
                    abortableSleep(150L, gen);
                }
                if ("idle".equals(wait)) {
                    abortableSleep(450L, gen);
                }
            }
            JSONObject res = new JSONObject();
            try {
                res.put("ok", true);
                res.put("url", tab.url);
                res.put("title", tab.title);
            } catch (Exception ignored) {}
            return res;
        });
    }

    JSONObject cmdSnapshot(int maxElements, int maxText, boolean includeAll) throws ApiError {
        int maxEl = clamp(maxElements, 1, 200, 80);
        int maxTxt = clamp(maxText, 100, 12000, 2500);
        return runSerialized("snapshot", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            JSONObject data;
            if ("about:blank".equals(tab.url) && tab.port == null) {
                data = buildEmptyBlankSnapshot();
            } else {
                JSONObject params = new JSONObject();
                try {
                    params.put("maxElements", maxEl);
                    params.put("maxText", maxTxt);
                    params.put("includeAll", includeAll);
                } catch (Exception ignored) {}
                data = callBridgeObj(tab, "snapshot", params, 12000L, gen);
            }
            assertAgentAllowed(gen);
            try {
                if (data.has("url")) tab.url = data.optString("url", tab.url);
                if (data.has("title")) tab.title = data.optString("title", tab.title);
                data.put("ok", true);
                data.put("mode", mode);
                JSONObject scroll = data.optJSONObject("scroll");
                JSONObject vp = new JSONObject();
                vp.put("width", scroll != null ? scroll.optInt("innerWidth", 400) : 400);
                vp.put("height", scroll != null ? scroll.optInt("innerHeight", 700) : 700);
                data.put("viewport", vp);
            } catch (Exception ignored) {}
            return data;
        });
    }

    private static JSONObject buildEmptyBlankSnapshot() {
        JSONObject o = new JSONObject();
        try {
            o.put("url", "about:blank");
            o.put("title", "");
            JSONObject scroll = new JSONObject();
            scroll.put("x", 0).put("y", 0).put("width", 0).put("height", 0).put("innerWidth", 400).put("innerHeight", 700);
            o.put("scroll", scroll);
            o.put("captchaHint", false);
            o.put("totalFound", 0);
            o.put("elements", new JSONArray());
            o.put("text", "");
        } catch (Exception ignored) {}
        return o;
    }

    JSONObject cmdClick(String target, Double xCoord, Double yCoord, boolean dbl) throws ApiError {
        return runSerialized("click", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            int clickX;
            int clickY;
            int innerW;
            int innerH;
            String labelText = "";

            if (target != null && !target.trim().isEmpty()) {
                JSONObject p = new JSONObject();
                try { p.put("target", target.trim()); } catch (Exception ignored) {}
                JSONObject info = callBridgeObj(tab, "inspectTarget", p, 4000L, gen);
                if (!info.optBoolean("ok", false)) {
                    throw new ApiError(404, "TARGET_NOT_FOUND", info.optString("reason", "Element nicht gefunden."));
                }
                if (info.optBoolean("disabled", false)) {
                    throw new ApiError(409, "ELEMENT_DISABLED", "Ziel-Element ist deaktiviert.");
                }
                abortableSleep(80L, gen);
                JSONObject refreshed = callBridgeObj(tab, "inspectTarget", p, 4000L, gen);
                if (!refreshed.optBoolean("ok", false)) {
                    throw new ApiError(404, "TARGET_NOT_FOUND", refreshed.optString("reason", "Element nicht gefunden."));
                }
                clickX = refreshed.optInt("x", 0);
                clickY = refreshed.optInt("y", 0);
                innerW = refreshed.optInt("innerWidth", 0);
                innerH = refreshed.optInt("innerHeight", 0);
                labelText = refreshed.optString("labelText", "");
            } else if (xCoord != null && yCoord != null) {
                clickX = (int) Math.round(xCoord);
                clickY = (int) Math.round(yCoord);
                JSONObject p = new JSONObject();
                try { p.put("x", clickX).put("y", clickY); } catch (Exception ignored) {}
                JSONObject ptInfo = callBridgeObj(tab, "inspectPoint", p, 3000L, gen);
                labelText = ptInfo.optString("labelText", "");
                innerW = ptInfo.optInt("innerWidth", 0);
                innerH = ptInfo.optInt("innerHeight", 0);
            } else {
                throw new ApiError(400, "INVALID_TARGET", "Ziel-Ref/Selektor oder Koordinaten erforderlich.");
            }

            checkCheckoutBlocked(labelText);
            assertAgentAllowed(gen);

            GeckoView gv = geckoView;
            boolean canNativeTouch = isBrowserVisible() && gv != null && gv.getWidth() > 0 && gv.getHeight() > 0;
            if (canNativeTouch) {
                float viewX = mapCssToViewX(gv, clickX, innerW);
                float viewY = mapCssToViewY(gv, clickY, innerH);
                dispatchTapOnUi(gv, viewX, viewY);
                if (dbl) {
                    abortableSleep(70L, gen);
                    dispatchTapOnUi(gv, viewX, viewY);
                }
            } else {
                JSONObject p = new JSONObject();
                try {
                    p.put("target", target == null ? "" : target);
                    p.put("x", clickX);
                    p.put("y", clickY);
                    p.put("dbl", dbl);
                } catch (Exception ignored) {}
                JSONObject res = callBridgeObj(tab, "domClick", p, 4000L, gen);
                if (!res.optBoolean("ok", false)) {
                    throw new ApiError(404, "TARGET_NOT_FOUND", res.optString("reason", "Klick fehlgeschlagen."));
                }
            }

            abortableSleep(280L, gen);
            assertAgentAllowed(gen);
            refreshTabMeta(tab, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("clicked", (target != null && !target.isEmpty()) ? target : (clickX + "," + clickY));
                out.put("x", clickX);
                out.put("y", clickY);
                out.put("url", tab.url);
                out.put("title", tab.title);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdType(String target, String text, boolean clear, boolean submit) throws ApiError {
        return runSerialized("type", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            if (submit) {
                JSONObject sp = new JSONObject();
                try { sp.put("target", target == null ? "" : target); } catch (Exception ignored) {}
                JSONObject submitInfo = callBridgeObj(tab, "inspectFormSubmit", sp, 3000L, gen);
                checkCheckoutBlocked(submitInfo.optString("submitLabel", ""));
            }
            JSONObject p = new JSONObject();
            try {
                p.put("target", target == null ? "" : target);
                p.put("text", text == null ? "" : text);
                p.put("clear", clear);
                p.put("submit", submit);
            } catch (Exception ignored) {}
            JSONObject res = callBridgeObj(tab, "type", p, 5000L, gen);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(404, "TARGET_NOT_FOUND", res.optString("reason", "Eingabefeld nicht gefunden."));
            }
            abortableSleep(submit ? 300L : 120L, gen);
            assertAgentAllowed(gen);
            refreshTabMeta(tab, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("url", tab.url);
                out.put("title", tab.title);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdSelect(String target, String valueOrLabel) throws ApiError {
        if (target == null || target.trim().isEmpty()) {
            throw new ApiError(400, "INVALID_TARGET", "Select-Ziel erforderlich.");
        }
        return runSerialized("select", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            JSONObject p = new JSONObject();
            try {
                p.put("target", target.trim());
                p.put("value", valueOrLabel == null ? "" : valueOrLabel);
            } catch (Exception ignored) {}
            JSONObject res = callBridgeObj(tab, "select", p, 4000L, gen);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(404, "SELECT_FAILED", res.optString("reason", "Auswahl fehlgeschlagen."));
            }
            abortableSleep(150L, gen);
            refreshTabMeta(tab, gen);
            return res;
        });
    }

    JSONObject cmdKey(String rawKey) throws ApiError {
        if (rawKey == null || rawKey.trim().isEmpty()) {
            throw new ApiError(400, "INVALID_KEY", "Taste erforderlich.");
        }
        String k = rawKey.trim();
        return runSerialized("key", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            if ("enter".equalsIgnoreCase(k) || "return".equalsIgnoreCase(k)) {
                JSONObject sp = new JSONObject();
                try { sp.put("target", ""); } catch (Exception ignored) {}
                JSONObject submitInfo = callBridgeObj(tab, "inspectFormSubmit", sp, 2000L, gen);
                checkCheckoutBlocked(submitInfo.optString("submitLabel", ""));
            }
            Integer code = mapAndroidKeyCode(k);
            GeckoView gv = geckoView;
            if (isBrowserVisible() && gv != null && code != null) {
                runOnUiSync(() -> {
                    gv.requestFocus();
                    long now = SystemClock.uptimeMillis();
                    gv.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0));
                    gv.dispatchKeyEvent(new KeyEvent(now, now + 15L, KeyEvent.ACTION_UP, code, 0));
                });
            } else {
                JSONObject p = new JSONObject();
                try { p.put("key", k); } catch (Exception ignored) {}
                callBridgeQuiet(tab, "domKey", p, 3000L, gen);
            }
            abortableSleep(140L, gen);
            refreshTabMeta(tab, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("key", k);
                out.put("url", tab.url);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdScroll(String directionOrPx) throws ApiError {
        return runSerialized("scroll", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            String dir = (directionOrPx == null || directionOrPx.trim().isEmpty())
                    ? "down"
                    : directionOrPx.trim().toLowerCase(Locale.ROOT);
            JSONObject p = new JSONObject();
            try { p.put("dir", dir); } catch (Exception ignored) {}
            JSONObject res = callBridgeObj(tab, "scroll", p, 4000L, gen);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(400, "INVALID_SCROLL", res.optString("reason", "Ungültiger Scrollwert."));
            }
            abortableSleep(120L, gen);
            refreshTabMeta(tab, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("url", tab.url);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdWait(long ms) throws ApiError {
        long clamped = Math.max(0L, Math.min(60000L, ms));
        return runSerialized("wait", gen -> {
            abortableSleep(clamped, gen);
            assertAgentAllowed(gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("waitedMs", clamped);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdWaitFor(String query, long timeoutMs) throws ApiError {
        if (query == null || query.trim().isEmpty()) {
            throw new ApiError(400, "INVALID_QUERY", "Suchtext oder Selektor erforderlich.");
        }
        String q = query.trim();
        long limit = Math.max(200L, Math.min(60000L, timeoutMs > 0 ? timeoutMs : 10000L));
        return runSerialized("wait-for", gen -> {
            BrowserTab tab = requireActiveTab();
            long deadline = SystemClock.uptimeMillis() + limit;
            JSONObject p = new JSONObject();
            try { p.put("query", q); } catch (Exception ignored) {}
            while (true) {
                assertAgentAllowed(gen);
                JSONObject hit = null;
                try {
                    hit = callBridgeObj(tab, "waitFor", p, 2500L, gen);
                } catch (ApiError ignored) {}
                if (hit != null && hit.optBoolean("found", false)) {
                    JSONObject out = new JSONObject();
                    try {
                        out.put("ok", true);
                        out.put("matched", hit.optString("matched", "text"));
                        out.put("query", q);
                    } catch (Exception ignored) {}
                    return out;
                }
                if (SystemClock.uptimeMillis() >= deadline) {
                    throw new ApiError(408, "WAIT_TIMEOUT", "Nicht rechtzeitig gefunden: " + q);
                }
                abortableSleep(250L, gen);
            }
        });
    }

    JSONObject cmdNav(String action) throws ApiError {
        String act = action == null ? "" : action.trim().toLowerCase(Locale.ROOT);
        if (!"back".equals(act) && !"forward".equals(act) && !"reload".equals(act)) {
            throw new ApiError(400, "INVALID_NAV", "Unbekannte Navigationsaktion.");
        }
        return runSerialized("nav:" + act, gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            boolean[] moved = {true};
            runOnUiSync(() -> {
                if ("back".equals(act)) {
                    if (tab.canGoBack) tab.session.goBack();
                    else moved[0] = false;
                } else if ("forward".equals(act)) {
                    if (tab.canGoForward) tab.session.goForward();
                    else moved[0] = false;
                } else {
                    tab.loading = true;
                    tab.session.reload();
                }
                updateUiToolbar();
            });
            if (moved[0]) {
                abortableSleep(450L, gen);
                refreshTabMeta(tab, gen);
            }
            JSONObject out = new JSONObject();
            try {
                out.put("ok", moved[0]);
                if (!moved[0]) {
                    out.put("reason", "back".equals(act) ? "Keine vorherige Seite" : "Keine nächste Seite");
                }
                out.put("url", tab.url);
                out.put("title", tab.title);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdMode(String newMode) throws ApiError {
        if (!"mobile".equals(newMode) && !"desktop".equals(newMode)) {
            throw new ApiError(400, "INVALID_MODE", "Modus muss 'mobile' oder 'desktop' sein.");
        }
        return runSerialized("mode", gen -> {
            assertAgentAllowed(gen);
            runOnUiSync(() -> {
                applyModeOnUi(newMode);
                BrowserTab t = activeTab();
                if (t != null && isHttpUrl(t.url)) t.session.reload();
            });
            abortableSleep(350L, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("mode", mode);
                out.put("viewport", getStatus().getJSONObject("viewport"));
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdTabs() {
        ensureInitializedSync();
        JSONObject out = new JSONObject();
        JSONArray arr = new JSONArray();
        runOnUiSync(() -> {
            for (int i = 0; i < tabs.size(); i++) {
                BrowserTab t = tabs.get(i);
                JSONObject item = new JSONObject();
                try {
                    item.put("index", i);
                    item.put("id", t.id);
                    item.put("title", t.title);
                    item.put("url", t.url);
                    item.put("active", i == activeIdx);
                    arr.put(item);
                } catch (Exception ignored) {}
            }
        });
        try {
            out.put("ok", true);
            out.put("tabs", arr);
        } catch (Exception ignored) {}
        return out;
    }

    JSONObject cmdNewTab(String rawUrl) throws ApiError {
        String url = (rawUrl == null || rawUrl.trim().isEmpty() || "about:blank".equals(rawUrl.trim()))
                ? "about:blank"
                : normalizeStrictUrl(rawUrl);
        return runSerialized("newtab", gen -> {
            assertAgentAllowed(gen);
            BrowserTab[] created = new BrowserTab[1];
            runOnUiSync(() -> created[0] = createAndSwitchTab(url));
            if (!"about:blank".equals(url)) {
                abortableSleep(500L, gen);
                refreshTabMeta(created[0], gen);
            }
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("tabId", created[0].id);
                out.put("url", created[0].url);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdSwitchTab(String target) throws ApiError {
        if (target == null || target.trim().isEmpty()) {
            throw new ApiError(400, "INVALID_TAB", "Tab-ID oder Index erforderlich.");
        }
        return runSerialized("switchtab", gen -> {
            assertAgentAllowed(gen);
            int idx = findTabIndex(target.trim());
            if (idx < 0) throw new ApiError(404, "TAB_NOT_FOUND", "Tab nicht gefunden: " + target);
            runOnUiSync(() -> switchToTabIndex(idx));
            abortableSleep(150L, gen);
            BrowserTab t = activeTab();
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("tabId", t != null ? t.id : "");
                out.put("url", t != null ? t.url : "");
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdCloseTab(String target) throws ApiError {
        return runSerialized("closetab", gen -> {
            assertAgentAllowed(gen);
            int idx = (target == null || target.trim().isEmpty()) ? activeIdx : findTabIndex(target.trim());
            if (idx < 0) throw new ApiError(404, "TAB_NOT_FOUND", "Tab nicht gefunden.");
            runOnUiSync(() -> closeTabAtIndex(idx, true));
            BrowserTab t = activeTab();
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("tabId", t != null ? t.id : "");
                out.put("url", t != null ? t.url : "");
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdScreenshot(String format, boolean fullPage) throws ApiError {
        String fmt = "png".equalsIgnoreCase(format) ? "png" : "jpeg";
        return runSerialized("screenshot", gen -> {
            assertAgentAllowed(gen);
            requireActiveTab();
            Bitmap bmp = captureGeckoBitmap(fullPage, gen);
            if (bmp == null) throw new ApiError(500, "SCREENSHOT_FAILED", "Screenshot konnte nicht erstellt werden.");
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            try {
                bmp.compress("png".equals(fmt) ? Bitmap.CompressFormat.PNG : Bitmap.CompressFormat.JPEG, 82, baos);
            } finally {
                bmp.recycle();
            }
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("format", fmt);
                out.put("data", Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP));
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdEval(String expr) throws ApiError {
        if (expr == null || expr.trim().isEmpty()) {
            throw new ApiError(400, "INVALID_JS", "JavaScript-Ausdruck erforderlich.");
        }
        return runSerialized("eval", gen -> {
            assertAgentAllowed(gen);
            BrowserTab tab = requireActiveTab();
            JSONObject p = new JSONObject();
            try { p.put("expr", expr); } catch (Exception ignored) {}
            Object val = callBridgeRaw(tab, "eval", p, 12000L, gen);
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("value", val == null ? JSONObject.NULL : val);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdHandoff(String reason, boolean wait, long timeoutMs) throws ApiError {
        String cleanReason = (reason == null || reason.trim().isEmpty()) ? "Nutzeraktion erforderlich" : reason.trim();
        long limit = Math.max(5000L, Math.min(900000L, timeoutMs > 0 ? timeoutMs : 300000L));
        return runSerialized("handoff", gen -> {
            assertAgentAllowed(gen);
            handoffActive = true;
            handoffReason = cleanReason;
            handoffAt = System.currentTimeMillis();
            updateUiBanner();
            emitStatus();
            host.onHaptic();

            boolean resumed = false;
            if (wait) {
                long deadline = SystemClock.uptimeMillis() + limit;
                synchronized (waitMonitor) {
                    while (handoffActive) {
                        assertAgentAllowed(gen);
                        long rem = deadline - SystemClock.uptimeMillis();
                        if (rem <= 0) {
                            handoffActive = false;
                            handoffReason = "";
                            updateUiBanner();
                            emitStatus();
                            throw new ApiError(408, "HANDOFF_TIMEOUT", "Zeitüberschreitung bei Übergabe an Nutzer.");
                        }
                        try {
                            waitMonitor.wait(Math.min(rem, 500L));
                        } catch (InterruptedException e) {
                            throw new ApiError(409, "ABORTED_BY_USER", "Übergabe unterbrochen.");
                        }
                    }
                }
                assertAgentAllowed(gen);
                resumed = true;
            }
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("resumed", resumed);
                out.put("handoffReason", cleanReason);
            } catch (Exception ignored) {}
            return out;
        });
    }

    JSONObject cmdClose() throws ApiError {
        return runSerialized("close", gen -> {
            runOnUiSync(() -> {
                while (!tabs.isEmpty()) {
                    closeTabAtIndex(tabs.size() - 1, false);
                }
                createAndSwitchTab("about:blank");
            });
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
            } catch (Exception ignored) {}
            return out;
        });
    }

    // --- Bridge RPC Helpers ---

    private WebExtension.Port waitForPort(BrowserTab tab, long timeoutMs, int gen) throws ApiError {
        long deadline = SystemClock.uptimeMillis() + Math.min(timeoutMs, 8000L);
        synchronized (tab.portLock) {
            while (tab.port == null) {
                assertAgentAllowed(gen);
                long rem = deadline - SystemClock.uptimeMillis();
                if (rem <= 0) {
                    throw new ApiError(504, "BRIDGE_UNAVAILABLE",
                            "GeckoView-Seitenbrücke noch nicht bereit (URL: " + tab.url + "). Bitte kurz warten oder neu laden.");
                }
                try {
                    tab.portLock.wait(Math.min(rem, 200L));
                } catch (InterruptedException e) {
                    throw new ApiError(409, "ABORTED_BY_USER", "Steuerung unterbrochen.");
                }
            }
            return tab.port;
        }
    }

    private Object callBridgeRaw(BrowserTab tab, String op, JSONObject params, long timeoutMs, int gen) throws ApiError {
        if (destroyed) throw new ApiError(503, "NATIVE_BROWSER_OFFLINE", "Browser beendet.");
        WebExtension.Port port = waitForPort(tab, timeoutMs, gen);
        int reqId = rpcSeq.incrementAndGet();
        JSONObject msg = new JSONObject();
        try {
            if (params != null) {
                JSONArray names = params.names();
                if (names != null) {
                    for (int i = 0; i < names.length(); i++) {
                        String k = names.getString(i);
                        msg.put(k, params.get(k));
                    }
                }
            }
            msg.put("id", reqId);
            msg.put("op", op);
        } catch (Exception e) {
            throw new ApiError(500, "BRIDGE_ENCODE_ERROR", e.getMessage());
        }

        CompletableFuture<JSONObject> fut = new CompletableFuture<>();
        tab.pendingRpc.put(reqId, fut);
        ui.post(() -> {
            try {
                port.postMessage(msg);
            } catch (Throwable t) {
                tab.pendingRpc.remove(reqId);
                fut.completeExceptionally(t);
            }
        });

        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        JSONObject reply;
        while (true) {
            assertAgentAllowed(gen);
            long rem = deadline - SystemClock.uptimeMillis();
            if (rem <= 0) {
                tab.pendingRpc.remove(reqId);
                throw new ApiError(504, "EVAL_TIMEOUT", "Zeitüberschreitung bei Browser-Bridge (" + op + ").");
            }
            try {
                reply = fut.get(Math.min(rem, 150L), TimeUnit.MILLISECONDS);
                break;
            } catch (TimeoutException ignored) {
            } catch (Exception e) {
                tab.pendingRpc.remove(reqId);
                Throwable cause = e.getCause() != null ? e.getCause() : e;
                throw new ApiError(500, "EVAL_ERROR", String.valueOf(cause.getMessage()));
            }
        }
        if (reply == null) {
            throw new ApiError(500, "EVAL_ERROR", "Leere Antwort von GeckoView-Bridge.");
        }
        if (!reply.optBoolean("ok", false)) {
            throw new ApiError(500, "JS_ERROR", reply.optString("error", "JS-Fehler"));
        }
        Object val = reply.opt("value");
        return val == JSONObject.NULL ? null : val;
    }

    private JSONObject callBridgeObj(BrowserTab tab, String op, JSONObject params, long timeoutMs, int gen) throws ApiError {
        Object val = callBridgeRaw(tab, op, params, timeoutMs, gen);
        if (val instanceof JSONObject) return (JSONObject) val;
        return new JSONObject();
    }

    private Object callBridgeQuiet(BrowserTab tab, String op, JSONObject params, long timeoutMs, int gen) {
        try {
            return callBridgeRaw(tab, op, params, timeoutMs, gen);
        } catch (Exception e) {
            return null;
        }
    }

    // --- Helpers ---

    private BrowserTab requireActiveTab() throws ApiError {
        BrowserTab t = activeTab();
        if (t == null) throw new ApiError(409, "BROWSER_NOT_RUNNING", "Kein aktiver Browser-Tab.");
        return t;
    }

    private int findTabIndex(String target) {
        for (int i = 0; i < tabs.size(); i++) {
            if (tabs.get(i).id.equals(target)) return i;
        }
        try {
            int idx = Integer.parseInt(target);
            if (idx >= 0 && idx < tabs.size()) return idx;
        } catch (NumberFormatException ignored) {}
        return -1;
    }

    private void checkCheckoutBlocked(String labelText) throws ApiError {
        String compact = (labelText == null ? "" : labelText).replaceAll("\\s+", " ").trim();
        if (compact.length() <= 100 && CHECKOUT_RE.matcher(compact).find()) {
            throw new ApiError(403, "CHECKOUT_BLOCKED", "Finaler Kauf-/Bezahlbutton blockiert. Bitte per deck-browser handoff an den Nutzer übergeben.");
        }
    }

    private void refreshTabMeta(BrowserTab tab, int gen) {
        if (tab == null || tab.port == null) return;
        Object val = callBridgeQuiet(tab, "meta", null, 1500L, gen);
        if (val instanceof JSONObject) {
            JSONObject m = (JSONObject) val;
            String u = m.optString("url", "");
            String tt = m.optString("title", "");
            if (!u.isEmpty()) tab.url = u;
            if (!tt.isEmpty()) tab.title = tt;
            if (tab == activeTab()) updateUiToolbar();
        }
    }

    private void runOnUiSync(Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
            return;
        }
        CompletableFuture<Void> done = new CompletableFuture<>();
        ui.post(() -> {
            try {
                task.run();
                done.complete(null);
            } catch (Throwable t) {
                done.completeExceptionally(t);
            }
        });
        try {
            done.get(8, TimeUnit.SECONDS);
        } catch (Exception ignored) {}
    }

    private float mapCssToViewX(View v, int cssX, int innerW) {
        float scale = innerW > 0 ? ((float) v.getWidth() / (float) innerW) : getResources().getDisplayMetrics().density;
        return Math.max(1f, Math.min(v.getWidth() - 2f, cssX * scale));
    }

    private float mapCssToViewY(View v, int cssY, int innerH) {
        float scale = innerH > 0 ? ((float) v.getHeight() / (float) innerH) : getResources().getDisplayMetrics().density;
        return Math.max(1f, Math.min(v.getHeight() - 2f, cssY * scale));
    }

    private void dispatchTapOnUi(View targetView, float vx, float vy) {
        runOnUiSync(() -> {
            long down = SystemClock.uptimeMillis();
            MotionEvent evDown = MotionEvent.obtain(down, down, MotionEvent.ACTION_DOWN, vx, vy, 0);
            targetView.dispatchTouchEvent(evDown);
            evDown.recycle();
        });
        try { Thread.sleep(35L); } catch (InterruptedException ignored) {}
        runOnUiSync(() -> {
            long now = SystemClock.uptimeMillis();
            MotionEvent evUp = MotionEvent.obtain(now - 35L, now, MotionEvent.ACTION_UP, vx, vy, 0);
            targetView.dispatchTouchEvent(evUp);
            evUp.recycle();
        });
    }

    private Bitmap captureGeckoBitmap(boolean fullPage, int gen) throws ApiError {
        GeckoView gv = geckoView;
        if (gv == null) return null;
        Bitmap bmp = captureSingleGeckoResult(gv, fullPage, gen);
        if (bmp == null && fullPage) {
            bmp = captureSingleGeckoResult(gv, false, gen);
        }
        return scaleDownIfHuge(bmp, 1080);
    }

    private Bitmap captureSingleGeckoResult(GeckoView gv, boolean fullPage, int gen) throws ApiError {
        CompletableFuture<Bitmap> fut = new CompletableFuture<>();
        ui.post(() -> {
            try {
                GeckoResult<Bitmap> gr = fullPage ? gv.captureFullPage() : gv.capturePixels();
                if (gr == null) {
                    fut.complete(null);
                    return;
                }
                gr.accept(fut::complete, err -> fut.complete(null));
            } catch (Throwable t) {
                fut.complete(null);
            }
        });
        long deadline = SystemClock.uptimeMillis() + 12000L;
        while (true) {
            assertAgentAllowed(gen);
            long rem = deadline - SystemClock.uptimeMillis();
            if (rem <= 0) return null;
            try {
                return fut.get(Math.min(rem, 150L), TimeUnit.MILLISECONDS);
            } catch (TimeoutException ignored) {
            } catch (Exception e) {
                return null;
            }
        }
    }

    private static Bitmap scaleDownIfHuge(Bitmap src, int maxW) {
        if (src == null || src.getWidth() <= maxW) return src;
        float ratio = (float) maxW / (float) src.getWidth();
        int dstH = Math.max(1, Math.round(src.getHeight() * ratio));
        Bitmap scaled = Bitmap.createScaledBitmap(src, maxW, dstH, true);
        if (scaled != src) src.recycle();
        return scaled;
    }

    private static int clamp(int val, int min, int max, int fallback) {
        if (val < min || val > max) return Math.max(min, Math.min(max, val == 0 ? fallback : val));
        return val;
    }

    private static boolean isHttpUrl(String u) {
        return u != null && (u.startsWith("http://") || u.startsWith("https://"));
    }

    private static String normalizeStrictUrl(String raw) throws ApiError {
        String text = raw == null ? "" : raw.trim();
        if (text.isEmpty()) throw new ApiError(400, "INVALID_URL", "URL darf nicht leer sein.");
        if ("about:blank".equals(text)) return "about:blank";
        String candidate = Pattern.compile("^[a-zA-Z][a-zA-Z0-9+.-]*:").matcher(text).find() ? text : ("https://" + text);
        try {
            URL u = new URL(candidate);
            String proto = u.getProtocol().toLowerCase(Locale.ROOT);
            if (!"http".equals(proto) && !"https".equals(proto)) {
                throw new ApiError(400, "FORBIDDEN_URL", "Nur http://, https:// oder about:blank sind erlaubt.");
            }
            return u.toString();
        } catch (ApiError ae) {
            throw ae;
        } catch (Exception e) {
            throw new ApiError(400, "INVALID_URL", "Ungültige URL.");
        }
    }

    private static String normalizeUserInputUrl(String raw) {
        if (raw == null) return null;
        String text = raw.trim();
        if (text.isEmpty()) return null;
        if ("about:blank".equals(text)) return "about:blank";
        if (Pattern.compile("^https?://", Pattern.CASE_INSENSITIVE).matcher(text).find()) {
            return text;
        }
        if (text.contains(" ") || !text.contains(".")) {
            return "https://www.google.com/search?q=" + Uri.encode(text);
        }
        return "https://" + text;
    }

    private static String parseIntentFallbackUrl(String intentUrl) {
        int idx = intentUrl.indexOf("S.browser_fallback_url=");
        if (idx < 0) return null;
        int start = idx + "S.browser_fallback_url=".length();
        int end = intentUrl.indexOf(';', start);
        String enc = end > start ? intentUrl.substring(start, end) : intentUrl.substring(start);
        try {
            return URLDecoder.decode(enc, "UTF-8");
        } catch (Exception e) {
            return null;
        }
    }

    private static Integer mapAndroidKeyCode(String key) {
        switch (key.toLowerCase(Locale.ROOT)) {
            case "enter":
            case "return": return KeyEvent.KEYCODE_ENTER;
            case "escape":
            case "esc": return KeyEvent.KEYCODE_ESCAPE;
            case "tab": return KeyEvent.KEYCODE_TAB;
            case "backspace": return KeyEvent.KEYCODE_DEL;
            case "delete":
            case "del": return KeyEvent.KEYCODE_FORWARD_DEL;
            case "space":
            case " ": return KeyEvent.KEYCODE_SPACE;
            case "arrowup":
            case "up": return KeyEvent.KEYCODE_DPAD_UP;
            case "arrowdown":
            case "down": return KeyEvent.KEYCODE_DPAD_DOWN;
            case "arrowleft":
            case "left": return KeyEvent.KEYCODE_DPAD_LEFT;
            case "arrowright":
            case "right": return KeyEvent.KEYCODE_DPAD_RIGHT;
            case "home": return KeyEvent.KEYCODE_MOVE_HOME;
            case "end": return KeyEvent.KEYCODE_MOVE_END;
            case "pageup": return KeyEvent.KEYCODE_PAGE_UP;
            case "pagedown": return KeyEvent.KEYCODE_PAGE_DOWN;
            default: return null;
        }
    }
}
