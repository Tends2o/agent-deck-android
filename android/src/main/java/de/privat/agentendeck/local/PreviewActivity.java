package de.privat.agentendeck.local;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

public final class PreviewActivity extends Activity {
    private WebView web;

    public static boolean isAllowed(String str) {
        if (str == null) {
            return false;
        }
        Uri uri = Uri.parse(str);
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if ("https".equals(scheme)) {
            return true;
        }
        if ("http".equals(scheme)) {
            return "127.0.0.1".equals(host) || "localhost".equals(host);
        }
        return false;
    }

    @Override
    public void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        String stringExtra = getIntent().getStringExtra("url");
        if (!isAllowed(stringExtra)) {
            finish();
            return;
        }
        LinearLayout linearLayout = new LinearLayout(this);
        linearLayout.setOrientation(1);
        linearLayout.setBackgroundColor(-16185077);
        TextView textView = new TextView(this);
        textView.setText(DeckStrings.t(this, "back_to_deck"));
        textView.setTextColor(-15419226);
        textView.setTextSize(15.0f);
        textView.setPadding(24, 18, 24, 18);
        textView.setOnClickListener(new View.OnClickListener() {
            @Override
            public final void onClick(View view) {
                PreviewActivity.this.m53lambda$onCreate$0$deprivatagentendecklocalPreviewActivity(view);
            }
        });
        linearLayout.addView(textView);
        this.web = new WebView(this);
        this.web.setBackgroundColor(-16185077);
        WebSettings settings = this.web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(2);
        this.web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView webView, WebResourceRequest webResourceRequest) {
                if (PreviewActivity.isAllowed(webResourceRequest.getUrl().toString())) {
                    return false;
                }
                try {
                    PreviewActivity.this.startActivity(new Intent("android.intent.action.VIEW", webResourceRequest.getUrl()));
                    return true;
                } catch (Exception e) {
                    return true;
                }
            }
        });
        linearLayout.addView(this.web, new LinearLayout.LayoutParams(-1, 0, 1.0f));
        setContentView(linearLayout);
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                linearLayout.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                    @Override
                    public final WindowInsets onApplyWindowInsets(View view, WindowInsets windowInsets) {
                        return PreviewActivity.lambda$onCreate$1(view, windowInsets);
                    }
                });
            }
        } catch (Throwable th) {
        }
        this.web.loadUrl(stringExtra);
    }

    /* synthetic */ void m53lambda$onCreate$0$deprivatagentendecklocalPreviewActivity(View view) {
        finish();
    }

    static /* synthetic */ WindowInsets lambda$onCreate$1(View view, WindowInsets windowInsets) {
        Insets insets = windowInsets.getInsets(WindowInsets.Type.systemBars());
        view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
        return windowInsets;
    }

    @Override
    public void onBackPressed() {
        if (this.web.canGoBack()) {
            this.web.goBack();
        } else {
            finish();
        }
    }

    @Override
    protected void onDestroy() {
        if (this.web != null) {
            this.web.destroy();
        }
        super.onDestroy();
    }
}
