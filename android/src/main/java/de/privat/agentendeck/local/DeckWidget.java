package de.privat.agentendeck.local;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.text.SpannableStringBuilder;
import android.text.style.ForegroundColorSpan;
import android.view.View;
import android.widget.RemoteViews;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

public final class DeckWidget extends AppWidgetProvider {
    static final int AMBER = -680437;
    static final int COBALT = -12877066;
    static final int CRIMSON = -770210;
    static final int DIM = -10855834;
    static final String EXTRA_SESSION = "session";
    static final int MUTED = -7434598;
    static final int PAPER = -723986;
    static final String REFRESH = "de.privat.agentendeck.local.WIDGET_REFRESH";
    static final int TEAL = -15419226;
    private static final Pattern TIMER = Pattern.compile("(\\d+)h\\s*(\\d+)m|(\\d+)m\\s*\\d+s|(\\d+)s$");

    static SharedPreferences prefs(Context context) {
        return MainActivity.migratedPrefs(context);
    }

    static void request(Context context) {
        context.sendBroadcast(new Intent(context, (Class<?>) DeckWidget.class).setAction(REFRESH));
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] iArr) {
        schedule(context);
        render(context);
        refresh(context, goAsync(), false);
    }

    @Override
    public void onEnabled(Context context) {
        schedule(context);
    }

    @Override
    public void onDisabled(Context context) {
        ((AlarmManager) context.getSystemService("alarm")).cancel(tick(context));
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager appWidgetManager, int i, Bundle bundle) {
        render(context);
    }

    @Override // android.appwidget.AppWidgetProvider, android.content.BroadcastReceiver
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (REFRESH.equals(intent.getAction()) && ids(context).length != 0) {
            boolean booleanExtra = intent.getBooleanExtra("manual", false);
            if (!booleanExtra) {
                PowerManager powerManager = (PowerManager) context.getSystemService("power");
                if (powerManager != null && !powerManager.isInteractive()) {
                    return;
                }
            } else {
                prefs(context).edit().putBoolean("widget_loading", true).apply();
                render(context);
            }
            refresh(context, goAsync(), booleanExtra);
        }
    }

    private static int[] ids(Context context) {
        return AppWidgetManager.getInstance(context).getAppWidgetIds(new ComponentName(context, (Class<?>) DeckWidget.class));
    }

    private static PendingIntent tick(Context context) {
        return PendingIntent.getBroadcast(context, 2, new Intent(context, (Class<?>) DeckWidget.class).setAction(REFRESH), 201326592);
    }

    private static void schedule(Context context) {
        ((AlarmManager) context.getSystemService("alarm")).setInexactRepeating(1, System.currentTimeMillis() + 300000, 300000L, tick(context));
    }

    private static String fetchOverview(Context context, String base, String token) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(base + "/api/overview").openConnection();
        try {
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(7500);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            int code = conn.getResponseCode();
            InputStream in = (code < 200 || code >= 300) ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            if (in != null) {
                try (InputStream stream = in) {
                    byte[] chunk = new byte[4096];
                    int n;
                    while ((n = stream.read(chunk)) != -1) body.write(chunk, 0, n);
                }
            }
            String text = new String(body.toByteArray(), StandardCharsets.UTF_8);
            if (code >= 200 && code < 300) {
                new JSONObject(text);
                return text;
            }
            throw new Exception(code == 401 ? DeckStrings.t(context, "w_key_invalid") : "HTTP " + code);
        } finally {
            conn.disconnect();
        }
    }

    private static void refresh(Context context, final BroadcastReceiver.PendingResult pendingResult, final boolean z) {
        final Context applicationContext = context.getApplicationContext();
        new Thread(new Runnable() {
            @Override
            public final void run() {
                DeckWidget.lambda$refresh$0(applicationContext, z, pendingResult);
            }
        }, "deck-widget").start();
    }

    static void lambda$refresh$0(Context context, boolean wake, BroadcastReceiver.PendingResult pendingResult) {
        SharedPreferences prefs = prefs(context);
        String base = prefs.getString("url", BuildConfig.SERVER_URL);
        String token = Engine.token(context);
        try {
            String json;
            try {
                json = fetchOverview(context, base, token);
            } catch (Exception first) {
                if (!wake || !base.startsWith("http://127.0.0.1") || !MainActivity.startEngine(context)) throw first;
                try {
                    Thread.sleep(1800L);
                } catch (InterruptedException ignored) {
                }
                json = fetchOverview(context, base, token);
            }
            prefs.edit().putString("widget_json", json).putLong("widget_time", System.currentTimeMillis())
                    .remove("widget_error").putBoolean("widget_loading", false).commit();
        } catch (Exception e) {
            String message = e.getMessage();
            if (message == null || message.length() >= 36) message = DeckStrings.t(context, "w_offline");
            prefs.edit().putString("widget_error", message).putBoolean("widget_loading", false).commit();
        } finally {
            render(context);
            if (pendingResult != null) pendingResult.finish();
        }
    }

    static JSONArray sessions(Context context) {
        try {
            return new JSONObject(prefs(context).getString("widget_json", "{}")).optJSONArray("sessions");
        } catch (Exception e) {
            return null;
        }
    }

    static void render(Context context) {
        JSONObject jSONObject;
        boolean z;
        String str;
        AppWidgetManager appWidgetManager = AppWidgetManager.getInstance(context);
        int[] iArrIds = ids(context);
        if (iArrIds.length == 0) {
            return;
        }
        SharedPreferences sharedPreferencesPrefs = prefs(context);
        try {
            jSONObject = new JSONObject(sharedPreferencesPrefs.getString("widget_json", "{}"));
        } catch (Exception e) {
            jSONObject = new JSONObject();
        }
        RemoteViews remoteViews = new RemoteViews(context.getPackageName(), R.layout.widget_deck);
        JSONObject jSONObjectOptJSONObject = jSONObject.optJSONObject("counts");
        if (jSONObjectOptJSONObject != null) {
            int iOptInt = jSONObjectOptJSONObject.optInt("running");
            int iOptInt2 = jSONObjectOptJSONObject.optInt("input");
            remoteViews.setTextViewText(R.id.running, String.valueOf(iOptInt));
            remoteViews.setTextColor(R.id.running, TEAL);
            remoteViews.setTextViewText(R.id.running_label, DeckStrings.t(context, iOptInt == 1 ? "w_agent_one" : "w_agent_many"));
            remoteViews.setTextViewText(R.id.count_working, DeckStrings.t(context, "w_working_cnt", jSONObjectOptJSONObject.optInt("working")));
            remoteViews.setViewVisibility(R.id.count_working, 0);
            remoteViews.setTextViewText(R.id.count_input, iOptInt2 == 1 ? DeckStrings.t(context, "w_question_one") : DeckStrings.t(context, "w_question_many", iOptInt2));
            remoteViews.setViewVisibility(R.id.count_input, iOptInt2 > 0 ? 0 : 8);
            remoteViews.setTextViewText(R.id.count_idle, DeckStrings.t(context, "w_ready_cnt", jSONObjectOptJSONObject.optInt("idle")));
            remoteViews.setViewVisibility(R.id.count_idle, 0);
        } else {
            remoteViews.setTextViewText(R.id.running, "–");
            remoteViews.setTextColor(R.id.running, MUTED);
            remoteViews.setTextViewText(R.id.running_label, "AGENT DECK LOCAL");
            remoteViews.setViewVisibility(R.id.count_working, 8);
            remoteViews.setViewVisibility(R.id.count_input, 8);
            remoteViews.setViewVisibility(R.id.count_idle, 8);
        }
        StringBuilder sb = new StringBuilder();
        long j = sharedPreferencesPrefs.getLong("widget_time", 0L);
        String string = sharedPreferencesPrefs.getString("widget_error", null);
        boolean z2 = sharedPreferencesPrefs.getBoolean("widget_loading", false);
        Locale loc = DeckStrings.locale(context);
        if (z2) {
            sb.append(DeckStrings.t(context, "w_updating"));
        } else if (string != null) {
            sb.append("OFFLINE · ").append(string.toUpperCase(loc));
        } else {
            sb.append("LOCAL · 127.0.0.1");
        }
        if (j > 0) {
            sb.append(" · ").append(new SimpleDateFormat("HH:mm", loc).format(new Date(j)));
        }
        JSONObject jSONObjectOptJSONObject2 = jSONObject.optJSONObject("agents");
        if (jSONObjectOptJSONObject2 == null) {
            z = z2;
        } else {
            String[] strArr = {"antigravity", "claude", "codex", "grok", "opencode", "hermes", "local"};
            for (int i = 0; i < strArr.length; i++) {
                String str2 = strArr[i];
                if (jSONObjectOptJSONObject2.optInt(str2) > 0) {
                    sb.append(" · ").append(alias(str2).toUpperCase(Locale.ROOT)).append(' ').append(jSONObjectOptJSONObject2.optInt(str2));
                }
            }
            z = z2;
        }
        remoteViews.setTextViewText(R.id.stand, sb.toString());
        remoteViews.setTextColor(R.id.stand, (string == null || z) ? MUTED : CRIMSON);
        if (jSONObjectOptJSONObject == null) {
            str = DeckStrings.t(context, string != null ? "w_empty_err" : "w_empty_loading");
        } else {
            str = DeckStrings.t(context, "w_empty_none");
        }
        remoteViews.setTextViewText(R.id.empty, str);
        PendingIntent activity = PendingIntent.getActivity(context, 1, new Intent(context, (Class<?>) MainActivity.class).addFlags(872415232), 201326592);
        PendingIntent activity2 = PendingIntent.getActivity(context, 3, new Intent(context, (Class<?>) MainActivity.class).addFlags(872415232), 167772160);
        PendingIntent broadcast = PendingIntent.getBroadcast(context, 4, new Intent(context, (Class<?>) DeckWidget.class).setAction(REFRESH).putExtra("manual", true), 201326592);
        remoteViews.setOnClickPendingIntent(R.id.header, activity);
        remoteViews.setOnClickPendingIntent(R.id.empty, activity);
        remoteViews.setOnClickPendingIntent(R.id.refresh, broadcast);
        remoteViews.setPendingIntentTemplate(R.id.list, activity2);
        remoteViews.setEmptyView(R.id.list, R.id.empty);
        if (Build.VERSION.SDK_INT >= 31) {
            RemoteViews.RemoteCollectionItems.Builder viewTypeCount = new RemoteViews.RemoteCollectionItems.Builder().setHasStableIds(true).setViewTypeCount(1);
            JSONArray jSONArrayOptJSONArray = jSONObject.optJSONArray("sessions");
            long jCurrentTimeMillis = System.currentTimeMillis();
            if (jSONArrayOptJSONArray != null) {
                for (int i3 = 0; i3 < jSONArrayOptJSONArray.length(); i3++) {
                    JSONObject jSONObjectOptJSONObject3 = jSONArrayOptJSONArray.optJSONObject(i3);
                    if (jSONObjectOptJSONObject3 != null) {
                        viewTypeCount.addItem(jSONObjectOptJSONObject3.optString("id").hashCode(), item(context, jSONObjectOptJSONObject3, jCurrentTimeMillis));
                    }
                }
            }
            remoteViews.setRemoteAdapter(R.id.list, viewTypeCount.build());
            appWidgetManager.updateAppWidget(iArrIds, remoteViews);
            return;
        }
        for (int i4 : iArrIds) {
            Intent intentPutExtra = new Intent(context, (Class<?>) DeckWidgetService.class).putExtra("appWidgetId", i4);
            intentPutExtra.setData(Uri.parse(intentPutExtra.toUri(1)));
            legacyAdapter(remoteViews, intentPutExtra);
            appWidgetManager.updateAppWidget(i4, remoteViews);
        }
        appWidgetManager.notifyAppWidgetViewDataChanged(iArrIds, R.id.list);
    }

    private static void legacyAdapter(RemoteViews remoteViews, Intent intent) {
        remoteViews.setRemoteAdapter(R.id.list, intent);
    }

    /* JADX WARN: Can't fix incorrect switch cases order, some code will duplicate */
    /* JADX WARN: Code duplicated, block: B:17:0x0030  */
    static String alias(String str) {
        switch (str) {
            case "antigravity":
                return "ag";
            case "claude":
                return "cc";
            case "codex":
                return "cx";
            case "grok":
                return "gk";
            case "opencode":
                return "oc";
            case "local":
                return "lo";
            case "hermes":
                return "hm";
            case "shell":
                return "sh";
            default:
                return "?";
        }
    }

    /* JADX WARN: Can't fix incorrect switch cases order, some code will duplicate */
    /* JADX WARN: Code duplicated, block: B:24:0x00c3  */
    static RemoteViews item(Context context, JSONObject jSONObject, long j) {
        int i;
        String str;
        RemoteViews remoteViews = new RemoteViews(context.getPackageName(), R.layout.widget_item);
        String strOptString = jSONObject.optString("state");
        String strOptString2 = jSONObject.optString("status");
        String strOptString3 = jSONObject.optString("detail");
        String strOptString4 = jSONObject.optString("title");
        String strOptString5 = jSONObject.optString("project");
        byte b = 1;
        int i2 = TEAL;
        try {
            i = Integer.parseInt(jSONObject.optString("color", "#14B8A6").substring(1), 16) | (-16777216);
        } catch (Exception e) {
            i = TEAL;
        }
        remoteViews.setTextViewText(R.id.avatar, jSONObject.optString("short", alias(jSONObject.optString("agent")).toUpperCase(Locale.ROOT)));
        remoteViews.setTextColor(R.id.avatar, i);
        // Agenten-Icon statt Kürzel; unbekannter Agent → weiter das Kürzel (beide Sichtbarkeiten
        // jedes Mal setzen, weil Listen-Einträge wiederverwendet werden)
        int icon = agentIcon(jSONObject.optString("agent"));
        remoteViews.setViewVisibility(R.id.avatar_icon, icon != 0 ? View.VISIBLE : View.GONE);
        remoteViews.setViewVisibility(R.id.avatar, icon != 0 ? View.GONE : View.VISIBLE);
        if (icon != 0) remoteViews.setImageViewResource(R.id.avatar_icon, icon);
        if (!strOptString5.isEmpty() && !strOptString4.toLowerCase(Locale.ROOT).contains(strOptString5.toLowerCase(Locale.ROOT))) {
            strOptString4 = strOptString4 + " · " + strOptString5;
        }
        remoteViews.setTextViewText(R.id.title, strOptString4);
        SpannableStringBuilder spannableStringBuilder = new SpannableStringBuilder();
        switch (strOptString.hashCode()) {
            case 3227604:
                if (!strOptString.equals("idle")) {
                    b = -1;
                } else {
                    b = 2;
                }
                break;
            case 100358090:
                if (!strOptString.equals("input")) {
                    b = -1;
                }
                break;
            case 1525164849:
                if (!strOptString.equals("working")) {
                    b = -1;
                } else {
                    b = 0;
                }
                break;
            default:
                b = -1;
                break;
        }
        switch (b) {
            case 0:
                if (!strOptString2.isEmpty()) {
                    lead(spannableStringBuilder, strOptString2.replaceAll("\\s*\\d+h\\s*\\d+m$|\\s*\\d+m\\s*\\d+s$|\\s*\\d+s$", ""), TEAL);
                }
                if (strOptString3.isEmpty() && strOptString2.isEmpty()) {
                    strOptString3 = DeckStrings.t(context, "w_detail_working");
                }
                spannableStringBuilder.append((CharSequence) strOptString3);
                str = DeckStrings.t(context, "w_state_working");
                break;
            case 1:
                i2 = AMBER;
                lead(spannableStringBuilder, DeckStrings.t(context, "w_lead_input"), AMBER);
                spannableStringBuilder.append((CharSequence) strOptString3);
                str = DeckStrings.t(context, "w_state_input");
                break;
            case 2:
                if (strOptString3.isEmpty()) {
                    strOptString3 = DeckStrings.t(context, "w_detail_idle");
                }
                spannableStringBuilder.append((CharSequence) strOptString3);
                i2 = COBALT;
                str = DeckStrings.t(context, "w_state_idle");
                break;
            default:
                spannableStringBuilder.append((CharSequence) DeckStrings.t(context, "w_detail_ended"));
                i2 = DIM;
                str = DeckStrings.t(context, "w_state_ended");
                break;
        }
        remoteViews.setTextViewText(R.id.detail, spannableStringBuilder);
        remoteViews.setTextViewText(R.id.state, str);
        remoteViews.setTextColor(R.id.state, i2);
        remoteViews.setInt(R.id.dot, "setColorFilter", i2);
        remoteViews.setTextColor(R.id.title, "ended".equals(strOptString) ? MUTED : PAPER);
        remoteViews.setTextViewText(R.id.time, elapsed(context, strOptString, strOptString2, j - jSONObject.optLong("since", j)));
        remoteViews.setOnClickFillInIntent(R.id.item, new Intent().putExtra(EXTRA_SESSION, jSONObject.optString("id")));
        return remoteViews;
    }

    private static void lead(SpannableStringBuilder spannableStringBuilder, String str, int i) {
        if (str.isEmpty()) {
            return;
        }
        spannableStringBuilder.append((CharSequence) str);
        spannableStringBuilder.setSpan(new ForegroundColorSpan(i), 0, str.length(), 33);
        spannableStringBuilder.append(" · ");
    }

    private static int agentIcon(String agent) {
        switch (agent) {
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

    private static String elapsed(Context context, String state, String status, long ms) {
        Matcher m = TIMER.matcher(status);
        if ("working".equals(state) && m.find()) {
            if (m.group(1) != null) return m.group(1) + "h " + m.group(2) + "m";
            if (m.group(3) != null) return m.group(3) + "m";
            return m.group(4) + "s";
        }
        long minutes = Math.max(0L, ms) / 60000;
        String nowWord = DeckStrings.t(context, "w_now");
        String text;
        if (minutes < 1) text = nowWord;
        else if (minutes < 60) text = minutes + "m";
        else if (minutes < 1440) text = (minutes / 60) + "h " + (minutes % 60) + "m";
        else text = (minutes / 1440) + "d";
        return ("working".equals(state) || text.equals(nowWord)) ? text : DeckStrings.t(context, "w_ago", text);
    }
}
