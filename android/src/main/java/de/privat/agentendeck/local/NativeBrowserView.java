package de.privat.agentendeck.local;

import android.app.Activity;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.ClipDrawable;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.net.Uri;
import android.net.http.SslError;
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
import android.view.PixelCopy;
import android.view.View;
import android.view.Window;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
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
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * GPU-accelerated multi-tab Android WebView browser embedded in MainActivity
 * with direct loopback automation support for the deck-browser CLI.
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

    private static final Pattern CHECKOUT_RE = Pattern.compile(
            "\\b(kostenpflichtig\\s+bestellen|zahlungspflichtig\\s+bestellen|verbindlich\\s+bestellen|"
            + "jetzt\\s+kaufen|kauf\\s+abschlie(?:ß|ss)en|bestellung\\s+(?:abschicken|absenden|aufgeben)|"
            + "jetzt\\s+bezahlen|sofort[-\\s]kaufen\\s+best[aä]tigen|place\\s+(?:your\\s+)?order|"
            + "buy\\s+it\\s+now|confirm\\s+and\\s+pay|pay\\s+now|complete\\s+purchase)\\b",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    private static final int MAX_TABS = 12;

    private static final class BrowserTab {
        final String id;
        final WebView webView;
        volatile String url = "about:blank";
        volatile String title = "";
        volatile boolean loading;
        volatile boolean canGoBack;
        volatile boolean canGoForward;
        volatile int loadSeq;

        BrowserTab(String id, WebView webView) {
            this.id = id;
            this.webView = webView;
        }
    }

    private final Host host;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Object opLock = new Object();
    private final Object waitMonitor = new Object();
    private final AtomicInteger tabSeq = new AtomicInteger(1);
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

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);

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

        // 4. Web Container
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
        if (t != null && t.webView.canGoBack()) {
            t.webView.goBack();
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
            t.loading = true;
            t.webView.loadUrl(norm);
            updateUiToolbar();
        });
    }

    void onHostStop() {
        ui.removeCallbacks(saveRunnable);
        saveSessionStateNow();
        try { CookieManager.getInstance().flush(); } catch (Throwable ignored) {}
    }

    void destroy() {
        destroyed = true;
        ui.removeCallbacks(saveRunnable);
        saveSessionStateNow();
        try { CookieManager.getInstance().flush(); } catch (Throwable ignored) {}
        abortGen.incrementAndGet();
        synchronized (waitMonitor) {
            waitMonitor.notifyAll();
        }
        Runnable cleanup = () -> {
            webContainer.removeAllViews();
            for (BrowserTab tab : tabs) {
                try {
                    tab.webView.stopLoading();
                    tab.webView.destroy();
                } catch (Throwable ignored) {}
            }
            tabs.clear();
            activeIdx = -1;
        };
        if (Looper.myLooper() == Looper.getMainLooper()) cleanup.run();
        else ui.post(cleanup);
    }

    // --- Tab & WebView Management (UI Thread) ---

    private void ensureInitializedOnUi() {
        if (initialized || destroyed) return;
        initialized = true;
        SessionState saved = loadSessionState();
        if (saved != null) {
            if ("desktop".equals(saved.mode) || "mobile".equals(saved.mode)) {
                this.mode = saved.mode;
            }
            for (String u : saved.urls) {
                if (tabs.size() >= MAX_TABS) break;
                BrowserTab t = createTabInternal(null);
                t.url = u;
            }
            if (!tabs.isEmpty()) {
                int idx = Math.max(0, Math.min(tabs.size() - 1, saved.activeIndex));
                switchToTabIndex(idx);
                BrowserTab active = activeTab();
                if (active != null && isHttpUrl(active.url)) {
                    active.loading = true;
                    active.webView.loadUrl(active.url);
                }
            }
        }
        if (tabs.isEmpty()) {
            createAndSwitchTab("about:blank");
        }
        updateUiToolbar();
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
        BrowserTab t = createTabInternal(initialUrl);
        switchToTabIndex(tabs.size() - 1);
        scheduleSaveSession();
        emitStatus();
        return t;
    }

    private BrowserTab createTabInternal(String initialUrl) {
        if (tabs.size() >= MAX_TABS) {
            // Recycle oldest non-active tab if at cap
            int removeIdx = (activeIdx == 0) ? 1 : 0;
            if (removeIdx < tabs.size()) {
                closeTabAtIndex(removeIdx, false);
            }
        }
        String id = "t" + tabSeq.getAndIncrement();
        WebView wv = new WebView(getContext());
        configureWebView(wv, this.mode);
        final BrowserTab tab = new BrowserTab(id, wv);
        wv.setVisibility(View.INVISIBLE);
        webContainer.addView(wv, 0, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return true;
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if ("http".equals(scheme) || "https".equals(scheme) || "about".equals(scheme)) {
                    return false;
                }
                if ("intent".equals(scheme)) {
                    String fallback = parseIntentFallbackUrl(uri.toString());
                    if (fallback != null && isHttpUrl(fallback)) {
                        view.loadUrl(fallback);
                        return true;
                    }
                    return true;
                }
                if ("mailto".equals(scheme) || "tel".equals(scheme) || "sms".equals(scheme)) {
                    host.onOpenExternalUrl(uri.toString());
                    return true;
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                tab.url = url != null ? url : tab.url;
                tab.loading = true;
                tab.canGoBack = view.canGoBack();
                tab.canGoForward = view.canGoForward();
                if (tab == activeTab()) updateUiToolbar();
                emitStatus();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                tab.url = url != null ? url : tab.url;
                String tTitle = view.getTitle();
                if (tTitle != null && !tTitle.isEmpty()) tab.title = tTitle;
                tab.loading = false;
                tab.canGoBack = view.canGoBack();
                tab.canGoForward = view.canGoForward();
                tab.loadSeq++;
                synchronized (waitMonitor) {
                    waitMonitor.notifyAll();
                }
                try { CookieManager.getInstance().flush(); } catch (Throwable ignored) {}
                scheduleSaveSession();
                if (tab == activeTab()) updateUiToolbar();
                refreshTabOverlayRows();
                emitStatus();
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (tab == activeTab()) {
                    progressBar.setProgress(newProgress);
                    progressBar.setVisibility((newProgress > 0 && newProgress < 100) ? View.VISIBLE : View.GONE);
                }
            }

            @Override
            public void onReceivedTitle(WebView view, String title) {
                if (title != null) tab.title = title;
                refreshTabOverlayRows();
                if (tab == activeTab()) emitStatus();
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, android.os.Message resultMsg) {
                if (resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) return false;
                BrowserTab child = createTabInternal(null);
                switchToTabIndex(tabs.size() - 1);
                ((WebView.WebViewTransport) resultMsg.obj).setWebView(child.webView);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public void onCloseWindow(WebView window) {
                for (int i = 0; i < tabs.size(); i++) {
                    if (tabs.get(i).webView == window) {
                        closeTabAtIndex(i, true);
                        break;
                    }
                }
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                host.onRequestFileChooser(filePathCallback);
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (!isBrowserVisible()) {
                    result.cancel();
                    return true;
                }
                return super.onJsAlert(view, url, message, result);
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (!isBrowserVisible()) {
                    result.cancel();
                    return true;
                }
                return super.onJsConfirm(view, url, message, result);
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                if (!isBrowserVisible()) {
                    result.cancel();
                    return true;
                }
                return super.onJsPrompt(view, url, message, defaultValue, result);
            }
        });

        wv.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) ->
                host.onDownloadRequested(url, userAgent, contentDisposition, mimetype));

        tabs.add(tab);
        if (initialUrl != null && !initialUrl.isEmpty() && !"about:blank".equals(initialUrl)) {
            tab.url = initialUrl;
            tab.loading = true;
            wv.loadUrl(initialUrl);
        }
        return tab;
    }

    private void switchToTabIndex(int idx) {
        if (idx < 0 || idx >= tabs.size()) return;
        activeIdx = idx;
        for (int i = 0; i < tabs.size(); i++) {
            BrowserTab t = tabs.get(i);
            t.webView.setVisibility(i == idx ? View.VISIBLE : View.INVISIBLE);
        }
        BrowserTab active = tabs.get(idx);
        active.webView.bringToFront();
        emptyHint.bringToFront();
        fsExitPill.bringToFront();
        if (isHttpUrl(active.url) && "about:blank".equals(active.webView.getUrl()) && !active.loading) {
            // Lazy-load restored background tabs when first switched to
            active.loading = true;
            active.webView.loadUrl(active.url);
        }
        updateUiToolbar();
        refreshTabOverlayRows();
        scheduleSaveSession();
    }

    private void closeTabAtIndex(int idx, boolean ensureOne) {
        if (idx < 0 || idx >= tabs.size()) return;
        BrowserTab removed = tabs.remove(idx);
        webContainer.removeView(removed.webView);
        try {
            removed.webView.stopLoading();
            removed.webView.destroy();
        } catch (Throwable ignored) {}
        if (tabs.isEmpty()) {
            activeIdx = -1;
            if (ensureOne) createAndSwitchTab("about:blank");
        } else {
            int nextIdx = Math.min(activeIdx > idx ? activeIdx - 1 : activeIdx, tabs.size() - 1);
            if (nextIdx < 0) nextIdx = 0;
            switchToTabIndex(nextIdx);
        }
        scheduleSaveSession();
        emitStatus();
    }

    private void configureWebView(WebView wv, String targetMode) {
        wv.setBackgroundColor(cBg);
        wv.setOverScrollMode(View.OVER_SCROLL_ALWAYS);
        wv.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(100);
        s.setUserAgentString(buildCleanUserAgent(targetMode));
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
    }

    private String buildCleanUserAgent(String targetMode) {
        String def = WebSettings.getDefaultUserAgent(getContext());
        if ("desktop".equals(targetMode)) {
            Matcher m = Pattern.compile("Chrome/([0-9.]+)").matcher(def);
            String chromeVer = m.find() ? m.group(1) : "131.0.0.0";
            return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chromeVer + " Safari/537.36";
        }
        String ua = def.replaceAll(";\\s*wv\\b", "").replaceAll("\\bVersion/\\d+\\.\\d+\\s*", "");
        return ua.replaceAll("\\s{2,}", " ").trim();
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
        t.loading = true;
        t.webView.loadUrl(url);
        updateUiToolbar();
    }

    private void onUiBack() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t != null && t.webView.canGoBack()) t.webView.goBack();
    }

    private void onUiForward() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t != null && t.webView.canGoForward()) t.webView.goForward();
    }

    private void onUiReloadStop() {
        host.onHaptic();
        BrowserTab t = activeTab();
        if (t == null) return;
        if (t.loading) t.webView.stopLoading();
        else if (isHttpUrl(t.url)) t.webView.reload();
    }

    private void toggleModeFromUi() {
        host.onHaptic();
        String next = "desktop".equals(this.mode) ? "mobile" : "desktop";
        applyModeOnUi(next);
        BrowserTab t = activeTab();
        if (t != null && isHttpUrl(t.url)) t.webView.reload();
        emitStatus();
    }

    private void applyModeOnUi(String nextMode) {
        this.mode = "desktop".equals(nextMode) ? "desktop" : "mobile";
        String ua = buildCleanUserAgent(this.mode);
        for (BrowserTab tab : tabs) {
            tab.webView.getSettings().setUserAgentString(ua);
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
            btnBack.setAlpha((t != null && t.webView.canGoBack()) ? 1.0f : 0.35f);
            btnFwd.setAlpha((t != null && t.webView.canGoForward()) ? 1.0f : 0.35f);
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
            o.put("backend", "native-webview");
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
                tab.url = normalized;
                tab.loading = !"about:blank".equals(normalized);
                tab.webView.loadUrl(normalized);
                updateUiToolbar();
            });
            if (!"about:blank".equals(normalized)) {
                long deadline = SystemClock.uptimeMillis() + 25000L;
                while (SystemClock.uptimeMillis() < deadline) {
                    assertAgentAllowed(gen);
                    if (tab.loadSeq > startSeq && !tab.loading) {
                        break;
                    }
                    if ("dom".equals(wait) && tab.url != null && !tab.loading) {
                        Object rs = evalJsonQuiet(tab, "document.readyState", 1500L);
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
            JSONObject data = evalJsonObj(tab, buildSnapshotScript(maxEl, maxTxt, includeAll), 12000L);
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
                JSONObject info = evalJsonObj(tab, buildTargetInspectScript(target.trim()), 4000L);
                if (!info.optBoolean("ok", false)) {
                    throw new ApiError(404, "TARGET_NOT_FOUND", info.optString("reason", "Element nicht gefunden."));
                }
                if (info.optBoolean("disabled", false)) {
                    throw new ApiError(409, "ELEMENT_DISABLED", "Ziel-Element ist deaktiviert.");
                }
                abortableSleep(80L, gen);
                JSONObject refreshed = evalJsonObj(tab, buildTargetInspectScript(target.trim()), 4000L);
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
                JSONObject ptInfo = evalJsonObj(tab, buildPointInspectScript(clickX, clickY), 3000L);
                labelText = ptInfo.optString("labelText", "");
                innerW = ptInfo.optInt("innerWidth", 0);
                innerH = ptInfo.optInt("innerHeight", 0);
            } else {
                throw new ApiError(400, "INVALID_TARGET", "Ziel-Ref/Selektor oder Koordinaten erforderlich.");
            }

            checkCheckoutBlocked(labelText);
            assertAgentAllowed(gen);

            boolean canNativeTouch = isBrowserVisible() && tab.webView.getWidth() > 0 && tab.webView.getHeight() > 0;
            if (canNativeTouch) {
                float viewX = mapCssToViewX(tab.webView, clickX, innerW);
                float viewY = mapCssToViewY(tab.webView, clickY, innerH);
                dispatchTapOnUi(tab.webView, viewX, viewY);
                if (dbl) {
                    abortableSleep(70L, gen);
                    dispatchTapOnUi(tab.webView, viewX, viewY);
                }
            } else {
                JSONObject res = evalJsonObj(tab, buildDomClickScript(target, clickX, clickY, dbl), 4000L);
                if (!res.optBoolean("ok", false)) {
                    throw new ApiError(404, "TARGET_NOT_FOUND", res.optString("reason", "Klick fehlgeschlagen."));
                }
            }

            abortableSleep(280L, gen);
            assertAgentAllowed(gen);
            refreshTabMeta(tab);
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
                JSONObject submitInfo = evalJsonObj(tab, buildInspectFormSubmitScript(target), 3000L);
                checkCheckoutBlocked(submitInfo.optString("submitLabel", ""));
            }
            JSONObject res = evalJsonObj(tab, buildTypeScript(target, text == null ? "" : text, clear, submit), 5000L);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(404, "TARGET_NOT_FOUND", res.optString("reason", "Eingabefeld nicht gefunden."));
            }
            abortableSleep(submit ? 300L : 120L, gen);
            assertAgentAllowed(gen);
            refreshTabMeta(tab);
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
            JSONObject res = evalJsonObj(tab, buildSelectScript(target.trim(), valueOrLabel == null ? "" : valueOrLabel), 4000L);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(404, "SELECT_FAILED", res.optString("reason", "Auswahl fehlgeschlagen."));
            }
            abortableSleep(150L, gen);
            refreshTabMeta(tab);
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
                JSONObject submitInfo = evalJsonObj(tab, buildInspectActiveSubmitScript(), 2000L);
                checkCheckoutBlocked(submitInfo.optString("submitLabel", ""));
            }
            Integer code = mapAndroidKeyCode(k);
            if (isBrowserVisible() && code != null) {
                runOnUiSync(() -> {
                    tab.webView.requestFocus();
                    long now = SystemClock.uptimeMillis();
                    tab.webView.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0));
                    tab.webView.dispatchKeyEvent(new KeyEvent(now, now + 15L, KeyEvent.ACTION_UP, code, 0));
                });
            } else {
                evalJsonQuiet(tab, buildDomKeyScript(k), 3000L);
            }
            abortableSleep(140L, gen);
            refreshTabMeta(tab);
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
            JSONObject res = evalJsonObj(tab, buildScrollScript(dir), 4000L);
            if (!res.optBoolean("ok", false)) {
                throw new ApiError(400, "INVALID_SCROLL", res.optString("reason", "Ungültiger Scrollwert."));
            }
            abortableSleep(120L, gen);
            refreshTabMeta(tab);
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
            while (true) {
                assertAgentAllowed(gen);
                JSONObject hit = evalJsonObj(tab, buildWaitForScript(q), 2500L);
                if (hit.optBoolean("found", false)) {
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
                    if (tab.webView.canGoBack()) tab.webView.goBack();
                    else moved[0] = false;
                } else if ("forward".equals(act)) {
                    if (tab.webView.canGoForward()) tab.webView.goForward();
                    else moved[0] = false;
                } else {
                    tab.loading = true;
                    tab.webView.reload();
                }
                updateUiToolbar();
            });
            if (moved[0]) {
                abortableSleep(450L, gen);
                refreshTabMeta(tab);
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
                if (t != null && isHttpUrl(t.url)) t.webView.reload();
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
                refreshTabMeta(created[0]);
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
            BrowserTab tab = requireActiveTab();
            Bitmap bmp = captureWebViewBitmap(tab.webView, fullPage);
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
            Object val = evalJsonRaw(tab, expr, 12000L);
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

    private void refreshTabMeta(BrowserTab tab) {
        runOnUiSync(() -> {
            String u = tab.webView.getUrl();
            String tt = tab.webView.getTitle();
            if (u != null && !u.isEmpty()) tab.url = u;
            if (tt != null) tab.title = tt;
            tab.canGoBack = tab.webView.canGoBack();
            tab.canGoForward = tab.webView.canGoForward();
            if (tab == activeTab()) updateUiToolbar();
        });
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

    private Object evalJsonRaw(BrowserTab tab, String jsExpr, long timeoutMs) throws ApiError {
        if (destroyed) throw new ApiError(503, "NATIVE_BROWSER_OFFLINE", "Browser beendet.");
        String wrapped = "JSON.stringify((function(){try{var __r=(" + jsExpr
                + ");return {__ok:true,value:(__r===undefined?null:__r)};}catch(e){return {__ok:false,error:String(e&&e.message||e)};}})())";
        CompletableFuture<String> fut = new CompletableFuture<>();
        ui.post(() -> {
            try {
                tab.webView.evaluateJavascript(wrapped, fut::complete);
            } catch (Throwable t) {
                fut.completeExceptionally(t);
            }
        });
        String raw;
        try {
            raw = fut.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Exception e) {
            throw new ApiError(504, "EVAL_TIMEOUT", "JavaScript-Auswertung fehlgeschlagen: " + e.getMessage());
        }
        if (raw == null || "null".equals(raw)) {
            throw new ApiError(500, "EVAL_ERROR", "Leere Antwort von WebView.evaluateJavascript.");
        }
        try {
            Object first = new JSONTokener(raw).nextValue();
            JSONObject wrapper = (first instanceof JSONObject)
                    ? (JSONObject) first
                    : new JSONObject(first instanceof String ? (String) first : raw);
            if (!wrapper.optBoolean("__ok", false)) {
                throw new ApiError(500, "JS_ERROR", wrapper.optString("error", "JS-Fehler"));
            }
            Object val = wrapper.opt("value");
            return val == JSONObject.NULL ? null : val;
        } catch (ApiError ae) {
            throw ae;
        } catch (Exception e) {
            throw new ApiError(500, "EVAL_PARSE_ERROR", "Ungültige JSON-Antwort: " + e.getMessage());
        }
    }

    private JSONObject evalJsonObj(BrowserTab tab, String jsExpr, long timeoutMs) throws ApiError {
        Object val = evalJsonRaw(tab, jsExpr, timeoutMs);
        if (val instanceof JSONObject) return (JSONObject) val;
        return new JSONObject();
    }

    private Object evalJsonQuiet(BrowserTab tab, String jsExpr, long timeoutMs) {
        try {
            return evalJsonRaw(tab, jsExpr, timeoutMs);
        } catch (Exception e) {
            return null;
        }
    }

    private float mapCssToViewX(WebView wv, int cssX, int innerW) {
        float scale = innerW > 0 ? ((float) wv.getWidth() / (float) innerW) : getResources().getDisplayMetrics().density;
        return Math.max(1f, Math.min(wv.getWidth() - 2f, cssX * scale));
    }

    private float mapCssToViewY(WebView wv, int cssY, int innerH) {
        float scale = innerH > 0 ? ((float) wv.getHeight() / (float) innerH) : getResources().getDisplayMetrics().density;
        return Math.max(1f, Math.min(wv.getHeight() - 2f, cssY * scale));
    }

    private void dispatchTapOnUi(WebView wv, float vx, float vy) {
        runOnUiSync(() -> {
            long down = SystemClock.uptimeMillis();
            MotionEvent evDown = MotionEvent.obtain(down, down, MotionEvent.ACTION_DOWN, vx, vy, 0);
            wv.dispatchTouchEvent(evDown);
            evDown.recycle();
        });
        try { Thread.sleep(35L); } catch (InterruptedException ignored) {}
        runOnUiSync(() -> {
            long now = SystemClock.uptimeMillis();
            MotionEvent evUp = MotionEvent.obtain(now - 35L, now, MotionEvent.ACTION_UP, vx, vy, 0);
            wv.dispatchTouchEvent(evUp);
            evUp.recycle();
        });
    }

    private Bitmap captureWebViewBitmap(WebView wv, boolean fullPage) {
        int[] dims = new int[4]; // width, height, scrollX, scrollY
        runOnUiSync(() -> {
            dims[0] = Math.max(360, wv.getWidth());
            dims[1] = Math.max(400, wv.getHeight());
            dims[2] = wv.getScrollX();
            dims[3] = wv.getScrollY();
        });
        int vw = dims[0];
        int vh = dims[1];

        if (!fullPage && isBrowserVisible() && MainActivity.isForeground()) {
            Activity act = host.activity();
            Window win = act != null ? act.getWindow() : null;
            if (win != null) {
                int[] loc = new int[2];
                runOnUiSync(() -> wv.getLocationInWindow(loc));
                if (vw > 0 && vh > 0) {
                    Bitmap bmp = Bitmap.createBitmap(vw, vh, Bitmap.Config.ARGB_8888);
                    CompletableFuture<Integer> copyRes = new CompletableFuture<>();
                    Rect rect = new Rect(loc[0], loc[1], loc[0] + vw, loc[1] + vh);
                    try {
                        PixelCopy.request(win, rect, bmp, copyRes::complete, ui);
                        if (copyRes.get(2500L, TimeUnit.MILLISECONDS) == PixelCopy.SUCCESS) {
                            return scaleDownIfHuge(bmp, 1080);
                        }
                    } catch (Throwable ignored) {}
                    bmp.recycle();
                }
            }
        }

        if (!fullPage) {
            Bitmap bmp = Bitmap.createBitmap(vw, vh, Bitmap.Config.ARGB_8888);
            runOnUiSync(() -> {
                Canvas canvas = new Canvas(bmp);
                canvas.translate(-wv.getScrollX(), -wv.getScrollY());
                wv.draw(canvas);
            });
            return scaleDownIfHuge(bmp, 1080);
        }

        // Scroll-stitch up to 3600px total height without needing global slowWholeDocumentDraw
        int[] totalH = new int[1];
        runOnUiSync(() -> totalH[0] = Math.max(vh, Math.min(3600, Math.round(wv.getContentHeight() * wv.getScale()))));
        int capH = totalH[0];
        Bitmap full = Bitmap.createBitmap(vw, capH, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(full);
        for (int y = 0; y < capH; y += vh) {
            final int targetY = y;
            final int sliceH = Math.min(vh, capH - y);
            Bitmap slice = Bitmap.createBitmap(vw, sliceH, Bitmap.Config.ARGB_8888);
            runOnUiSync(() -> {
                wv.scrollTo(dims[2], targetY);
                Canvas sc = new Canvas(slice);
                sc.translate(-wv.getScrollX(), -wv.getScrollY());
                wv.draw(sc);
            });
            canvas.drawBitmap(slice, 0f, (float) y, null);
            slice.recycle();
        }
        runOnUiSync(() -> wv.scrollTo(dims[2], dims[3]));
        return scaleDownIfHuge(full, 1080);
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

    // --- Injected DOM Scripts ---

    private static String buildSnapshotScript(int maxElements, int maxText, boolean includeAll) {
        return "(() => {\n"
                + "const maxEl = " + maxElements + ";\n"
                + "const maxTxt = " + maxText + ";\n"
                + "const includeAll = " + (includeAll ? "true" : "false") + ";\n"
                + "const refs = new Map();\n"
                + "window.__deckRefs = refs;\n"
                + "const ROLES = new Set(['button','link','textbox','searchbox','combobox','checkbox','radio','tab','menuitem','switch','option']);\n"
                + "const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();\n"
                + "const cut = (s, n = 120) => { const t = norm(s); return t.length > n ? t.slice(0, n - 1) + '…' : t; };\n"
                + "function isVisible(el, rect) {\n"
                + "  if (!rect || rect.width < 4 || rect.height < 4) return false;\n"
                + "  const st = el.ownerDocument.defaultView.getComputedStyle(el);\n"
                + "  if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;\n"
                + "  return true;\n"
                + "}\n"
                + "function isInteractive(el, st) {\n"
                + "  const tag = el.tagName;\n"
                + "  if (tag === 'INPUT') return (el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';\n"
                + "  if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;\n"
                + "  if (tag === 'A') return el.hasAttribute('href') || !!el.getAttribute('role');\n"
                + "  const role = (el.getAttribute('role') || '').toLowerCase();\n"
                + "  if (ROLES.has(role)) return true;\n"
                + "  const ce = el.getAttribute('contenteditable');\n"
                + "  if (ce === '' || ce === 'true') return true;\n"
                + "  if (el.hasAttribute('onclick')) return true;\n"
                + "  if (st && st.cursor === 'pointer' && el.children.length <= 3 && norm(el.innerText || '').length > 0 && norm(el.innerText || '').length <= 80) return true;\n"
                + "  return false;\n"
                + "}\n"
                + "function labelFor(el) {\n"
                + "  const doc = el.ownerDocument;\n"
                + "  let lbl = el.getAttribute('aria-label') || '';\n"
                + "  if (!lbl && el.id) {\n"
                + "    try { const forEl = doc.querySelector('label[for=\"' + CSS.escape(el.id) + '\"]'); if (forEl) lbl = forEl.innerText || forEl.textContent || ''; } catch {}\n"
                + "  }\n"
                + "  if (!lbl && el.closest) { const wrap = el.closest('label'); if (wrap) lbl = wrap.innerText || wrap.textContent || ''; }\n"
                + "  return cut(lbl || el.getAttribute('title') || el.getAttribute('alt') || '', 100);\n"
                + "}\n"
                + "const candidates = []; const seen = new Set();\n"
                + "function walk(root, offX, offY) {\n"
                + "  if (!root) return;\n"
                + "  const doc = root.ownerDocument || (root.nodeType === 9 ? root : document);\n"
                + "  const win = doc.defaultView || window;\n"
                + "  const stack = [root];\n"
                + "  while (stack.length && candidates.length < 450) {\n"
                + "    const node = stack.pop();\n"
                + "    if (!node || node.nodeType !== 1) continue;\n"
                + "    if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE' || node.tagName === 'NOSCRIPT' || node.tagName === 'SVG') continue;\n"
                + "    if (!seen.has(node)) {\n"
                + "      seen.add(node);\n"
                + "      const rect = node.getBoundingClientRect();\n"
                + "      const st = win.getComputedStyle(node);\n"
                + "      if (st && st.display !== 'none' && st.visibility !== 'hidden') {\n"
                + "        if (isInteractive(node, st) && isVisible(node, rect)) {\n"
                + "          const absRect = { x: Math.round(rect.left + offX), y: Math.round(rect.top + offY), w: Math.round(rect.width), h: Math.round(rect.height) };\n"
                + "          const inView = absRect.y + absRect.h > 0 && absRect.x + absRect.w > 0 && absRect.y < window.innerHeight && absRect.x < window.innerWidth;\n"
                + "          candidates.push({ el: node, rect: absRect, inView, offX, offY });\n"
                + "        }\n"
                + "        if (node.shadowRoot) { const ch = node.shadowRoot.children; for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]); }\n"
                + "        if (node.tagName === 'IFRAME') { try { const sd = node.contentDocument; if (sd && sd.body) walk(sd.body, offX + rect.left, offY + rect.top); } catch {} }\n"
                + "      }\n"
                + "    }\n"
                + "    const children = node.children; for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);\n"
                + "  }\n"
                + "}\n"
                + "if (document.body) walk(document.body, 0, 0);\n"
                + "const prioritized = [...candidates.filter(c => c.inView), ...(includeAll ? candidates.filter(c => !c.inView) : candidates.filter(c => !c.inView).slice(0, maxEl))].slice(0, maxEl);\n"
                + "const elements = prioritized.map((item, idx) => {\n"
                + "  const ref = 'e' + (idx + 1); const el = item.el;\n"
                + "  refs.set(ref, { el, offX: item.offX, offY: item.offY });\n"
                + "  const tag = el.tagName.toLowerCase();\n"
                + "  const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';\n"
                + "  let value = '';\n"
                + "  if (tag === 'input' || tag === 'textarea') value = type === 'password' ? (el.value ? '***' : '') : cut(el.value, 80);\n"
                + "  else if (tag === 'select') { const opt = el.options && el.options[el.selectedIndex]; value = cut(opt ? (opt.textContent || opt.value) : el.value, 80); }\n"
                + "  const text = cut(el.innerText || el.textContent || (tag === 'input' && (type === 'submit' || type === 'button') ? el.value : ''), 100);\n"
                + "  return { ref, tag, role: (el.getAttribute('role') || '').toLowerCase(), type, text, label: labelFor(el),\n"
                + "    placeholder: cut(el.getAttribute('placeholder') || '', 60), value,\n"
                + "    checked: (type === 'checkbox' || type === 'radio') ? !!el.checked : undefined,\n"
                + "    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',\n"
                + "    href: tag === 'a' ? cut(el.getAttribute('href') || '', 120) : '', inView: item.inView, rect: item.rect };\n"
                + "});\n"
                + "const rawText = (document.body ? document.body.innerText : '') || '';\n"
                + "const cleanedText = rawText.replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();\n"
                + "const text = cleanedText.length > maxTxt ? cleanedText.slice(0, maxTxt - 1) + '…' : cleanedText;\n"
                + "const iframeSrcs = Array.from(document.querySelectorAll('iframe')).map(f => f.src || '').join(' ');\n"
                + "const hintHaystack = (location.href + ' ' + document.title + ' ' + iframeSrcs + ' ' + cleanedText.slice(0, 6000));\n"
                + "const captchaHint = /recaptcha|hcaptcha|turnstile|challenges\\.cloudflare|captcha|verify you are human|bist du ein mensch|bot-?pr[üu]fung|zugriff verweigert/i.test(hintHaystack);\n"
                + "return { url: location.href, title: document.title || '',\n"
                + "  scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), width: Math.round(document.documentElement.scrollWidth || 0), height: Math.round(document.documentElement.scrollHeight || 0), innerWidth: window.innerWidth, innerHeight: window.innerHeight },\n"
                + "  captchaHint, totalFound: candidates.length, elements, text };\n"
                + "})()";
    }

    private static String buildFindHelperJs() {
        return "function __findTarget(target) {\n"
                + "  if (/^e\\d+$/.test(target)) {\n"
                + "    const entry = window.__deckRefs && window.__deckRefs.get(target);\n"
                + "    if (!entry) return { error: 'Element-Ref \"' + target + '\" nicht gefunden. Bitte zuerst snapshot ausführen.' };\n"
                + "    if (!entry.el || !entry.el.isConnected) return { error: 'Element-Ref \"' + target + '\" ist nicht mehr im DOM. Bitte snapshot wiederholen.' };\n"
                + "    return entry;\n"
                + "  }\n"
                + "  function findShadow(root, sel) {\n"
                + "    try { const d = root.querySelector(sel); if (d) return { el: d, offX: 0, offY: 0 }; } catch (e) { return { error: 'Ungültiger CSS-Selektor: ' + e.message }; }\n"
                + "    const stack = [root.body || root.documentElement].filter(Boolean);\n"
                + "    while (stack.length) {\n"
                + "      const node = stack.pop();\n"
                + "      if (node.shadowRoot) {\n"
                + "        try { const hit = node.shadowRoot.querySelector(sel); if (hit) return { el: hit, offX: 0, offY: 0 }; } catch {}\n"
                + "        for (let i = node.shadowRoot.children.length - 1; i >= 0; i--) stack.push(node.shadowRoot.children[i]);\n"
                + "      }\n"
                + "      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);\n"
                + "    }\n"
                + "    return null;\n"
                + "  }\n"
                + "  const found = findShadow(document, target);\n"
                + "  if (!found) return { error: 'Element nicht gefunden: ' + target };\n"
                + "  return found;\n"
                + "}\n";
    }

    private static String buildTargetInspectScript(String target) {
        return "((target) => {\n" + buildFindHelperJs()
                + "const entry = __findTarget(target);\n"
                + "if (entry.error) return { ok: false, reason: entry.error };\n"
                + "const el = entry.el;\n"
                + "if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });\n"
                + "const rect = el.getBoundingClientRect();\n"
                + "const x = Math.round(rect.left + entry.offX + rect.width / 2);\n"
                + "const y = Math.round(rect.top + entry.offY + rect.height / 2);\n"
                + "const owner = el.closest ? (el.closest('button, a, [role=\"button\"], input[type=\"submit\"]') || el) : el;\n"
                + "const labelText = [el.innerText, el.textContent, el.value, el.getAttribute && el.getAttribute('aria-label'), el.getAttribute && el.getAttribute('title'),\n"
                + "  owner !== el ? (owner.innerText || owner.getAttribute?.('aria-label') || '') : ''].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();\n"
                + "return { ok: true, tag: el.tagName.toLowerCase(), disabled: !!el.disabled || el.getAttribute?.('aria-disabled') === 'true',\n"
                + "  x, y, innerWidth: window.innerWidth || 0, innerHeight: window.innerHeight || 0, labelText };\n"
                + "})(" + JSONObject.quote(target) + ")";
    }

    private static String buildPointInspectScript(int x, int y) {
        return "((x, y) => {\n"
                + "const el = document.elementFromPoint(x, y);\n"
                + "const iw = window.innerWidth || 0, ih = window.innerHeight || 0;\n"
                + "if (!el) return { labelText: '', innerWidth: iw, innerHeight: ih };\n"
                + "const owner = el.closest ? (el.closest('button, a, [role=\"button\"], input[type=\"submit\"]') || el) : el;\n"
                + "const labelText = [owner.innerText, owner.textContent, owner.value, owner.getAttribute && owner.getAttribute('aria-label'), owner.getAttribute && owner.getAttribute('title')].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();\n"
                + "return { labelText, innerWidth: iw, innerHeight: ih };\n"
                + "})(" + x + ", " + y + ")";
    }

    private static String buildDomClickScript(String target, int x, int y, boolean dbl) {
        String tq = JSONObject.quote(target == null ? "" : target);
        return "((target, x, y, dbl) => {\n" + buildFindHelperJs()
                + "let el = null;\n"
                + "if (target) { const entry = __findTarget(target); if (entry.error) return { ok: false, reason: entry.error }; el = entry.el; }\n"
                + "else { el = document.elementFromPoint(x, y); if (!el) return { ok: false, reason: 'Kein Element an Punkt ' + x + ',' + y }; }\n"
                + "if (el.focus) el.focus();\n"
                + "for (let i = 0; i < (dbl ? 2 : 1); i++) {\n"
                + "  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));\n"
                + "  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));\n"
                + "  if (typeof el.click === 'function') el.click();\n"
                + "  else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));\n"
                + "}\n"
                + "if (dbl) el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y }));\n"
                + "return { ok: true };\n"
                + "})(" + tq + ", " + x + ", " + y + ", " + (dbl ? "true" : "false") + ")";
    }

    private static String buildInspectFormSubmitScript(String target) {
        return "((target) => {\n" + buildFindHelperJs()
                + "let el = document.activeElement;\n"
                + "if (target) { const e = __findTarget(target); if (e && !e.error) el = e.el; }\n"
                + "const form = el && el.closest ? el.closest('form') : null;\n"
                + "if (!form) return { submitLabel: '' };\n"
                + "const btn = form.querySelector('button[type=\"submit\"], button:not([type]), input[type=\"submit\"]');\n"
                + "const txt = btn ? [btn.innerText, btn.textContent, btn.value, btn.getAttribute('aria-label')].filter(Boolean).join(' ') : '';\n"
                + "return { submitLabel: txt.replace(/\\s+/g, ' ').trim() };\n"
                + "})(" + JSONObject.quote(target == null ? "" : target) + ")";
    }

    private static String buildInspectActiveSubmitScript() {
        return buildInspectFormSubmitScript("");
    }

    private static String buildTypeScript(String target, String text, boolean clear, boolean submit) {
        return "((target, text, clear, submit) => {\n" + buildFindHelperJs()
                + "let el = document.activeElement;\n"
                + "if (target) { const entry = __findTarget(target); if (entry.error) return { ok: false, reason: entry.error }; el = entry.el; }\n"
                + "if (!el) return { ok: false, reason: 'Kein aktives Eingabefeld.' };\n"
                + "if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });\n"
                + "if (el.focus) el.focus();\n"
                + "if (el.isContentEditable) {\n"
                + "  if (clear) el.textContent = '';\n"
                + "  el.textContent = (el.textContent || '') + text;\n"
                + "  el.dispatchEvent(new Event('input', { bubbles: true }));\n"
                + "} else {\n"
                + "  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'INPUT' ? HTMLInputElement.prototype : null);\n"
                + "  const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');\n"
                + "  const nextVal = clear ? text : ((el.value || '') + text);\n"
                + "  if (desc && desc.set) desc.set.call(el, nextVal); else el.value = nextVal;\n"
                + "  el.dispatchEvent(new Event('input', { bubbles: true }));\n"
                + "  el.dispatchEvent(new Event('change', { bubbles: true }));\n"
                + "}\n"
                + "if (submit) {\n"
                + "  const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };\n"
                + "  const kdOk = el.dispatchEvent(new KeyboardEvent('keydown', opts));\n"
                + "  el.dispatchEvent(new KeyboardEvent('keypress', opts));\n"
                + "  el.dispatchEvent(new KeyboardEvent('keyup', opts));\n"
                + "  const form = el.closest ? el.closest('form') : null;\n"
                + "  if (kdOk && form) {\n"
                + "    if (typeof form.requestSubmit === 'function') form.requestSubmit();\n"
                + "    else form.submit();\n"
                + "  }\n"
                + "}\n"
                + "return { ok: true };\n"
                + "})(" + JSONObject.quote(target == null ? "" : target) + ", " + JSONObject.quote(text) + ", " + (clear ? "true" : "false") + ", " + (submit ? "true" : "false") + ")";
    }

    private static String buildSelectScript(String target, String valueOrLabel) {
        return "((target, wanted) => {\n" + buildFindHelperJs()
                + "const entry = __findTarget(target);\n"
                + "if (entry.error) return { ok: false, reason: entry.error };\n"
                + "const el = entry.el;\n"
                + "if (!el || !el.isConnected) return { ok: false, reason: 'Select-Element nicht gefunden: ' + target };\n"
                + "if (el.tagName !== 'SELECT') return { ok: false, reason: 'Element ist kein <select>: ' + el.tagName };\n"
                + "const opts = Array.from(el.options || []);\n"
                + "const low = String(wanted).trim().toLowerCase();\n"
                + "const match = opts.find(o => o.value === wanted) || opts.find(o => o.textContent.trim().toLowerCase() === low) || opts.find(o => o.textContent.trim().toLowerCase().includes(low));\n"
                + "if (!match) return { ok: false, reason: 'Option nicht gefunden: ' + wanted };\n"
                + "el.value = match.value;\n"
                + "el.dispatchEvent(new Event('input', { bubbles: true }));\n"
                + "el.dispatchEvent(new Event('change', { bubbles: true }));\n"
                + "return { ok: true, value: match.value, label: match.textContent.trim() };\n"
                + "})(" + JSONObject.quote(target) + ", " + JSONObject.quote(valueOrLabel) + ")";
    }

    private static String buildDomKeyScript(String keyName) {
        return "((k) => {\n"
                + "const el = document.activeElement || document.body;\n"
                + "const opts = { key: k, code: k, bubbles: true, cancelable: true };\n"
                + "el.dispatchEvent(new KeyboardEvent('keydown', opts));\n"
                + "el.dispatchEvent(new KeyboardEvent('keypress', opts));\n"
                + "el.dispatchEvent(new KeyboardEvent('keyup', opts));\n"
                + "return true;\n"
                + "})(" + JSONObject.quote(keyName) + ")";
    }

    private static String buildScrollScript(String dir) {
        return "((dir) => {\n"
                + "if (dir === 'top') { window.scrollTo({ top: 0, behavior: 'instant' }); return { ok: true }; }\n"
                + "if (dir === 'bottom') { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }); return { ok: true }; }\n"
                + "let dy = dir === 'down' ? Math.round((window.innerHeight || 700) * 0.75) : (dir === 'up' ? -Math.round((window.innerHeight || 700) * 0.75) : Number(dir));\n"
                + "if (!Number.isFinite(dy)) return { ok: false, reason: 'Ungültiger Scrollwert: ' + dir };\n"
                + "const beforeY = window.scrollY;\n"
                + "window.scrollBy({ top: dy, left: 0, behavior: 'instant' });\n"
                + "if (window.scrollY === beforeY) {\n"
                + "  const cand = Array.from(document.querySelectorAll('*')).find(el => { const st = getComputedStyle(el); return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20; });\n"
                + "  if (cand) cand.scrollTop += dy;\n"
                + "}\n"
                + "return { ok: true, y: Math.round(window.scrollY) };\n"
                + "})(" + JSONObject.quote(dir) + ")";
    }

    private static String buildWaitForScript(String query) {
        return "((q) => {\n"
                + "try {\n"
                + "  const el = document.querySelector(q);\n"
                + "  if (el) {\n"
                + "    const r = el.getBoundingClientRect();\n"
                + "    const st = getComputedStyle(el);\n"
                + "    if (r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden') return { found: true, matched: 'selector' };\n"
                + "  }\n"
                + "} catch {}\n"
                + "const bodyText = (document.body ? document.body.innerText : '') || '';\n"
                + "if (bodyText.toLowerCase().includes(q.toLowerCase())) return { found: true, matched: 'text' };\n"
                + "return { found: false };\n"
                + "})(" + JSONObject.quote(query) + ")";
    }
}
