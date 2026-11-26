package de.privat.agentendeck.local;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.widget.Toast;
import java.io.File;

final class TermuxCompat {
    private TermuxCompat() {
    }

    static void open(Context context, Intent intent) {
        Intent intentPutExtra;
        Uri data = intent.getData();
        if (data == null) {
            return;
        }
        boolean zEquals = "android.intent.action.SEND".equals(intent.getAction());
        String stringExtra = intent.getStringExtra("content-type");
        boolean booleanExtra = intent.getBooleanExtra("chooser", false);
        String scheme = data.getScheme();
        if (scheme == null || "file".equals(scheme)) {
            File file = new File(data.getPath());
            if (!file.isFile()) {
                toast(context, DeckStrings.t(context, "file_not_found", String.valueOf(file)));
                return;
            }
            Uri uriUriFor = OpenFiles.uriFor(context.getPackageName() + ".open", file);
            if (stringExtra == null) {
                stringExtra = context.getContentResolver().getType(uriUriFor);
            }
            intentPutExtra = zEquals ? new Intent("android.intent.action.SEND").setType(stringExtra).putExtra("android.intent.extra.STREAM", uriUriFor) : new Intent("android.intent.action.VIEW").setDataAndType(uriUriFor, stringExtra);
            intentPutExtra.addFlags(1);
        } else {
            intentPutExtra = zEquals ? new Intent("android.intent.action.SEND").setType("text/plain").putExtra("android.intent.extra.TEXT", data.toString()) : new Intent("android.intent.action.VIEW", data);
        }
        if (booleanExtra || zEquals) {
            intentPutExtra = Intent.createChooser(intentPutExtra, null);
        }
        intentPutExtra.addFlags(268435456);
        try {
            context.startActivity(intentPutExtra);
        } catch (Exception e) {
            toast(context, DeckStrings.t(context, "no_app_to_open"));
        }
    }

    static void reloadStyle(Context context, Intent intent) {
        if ("storage".equals(intent.getStringExtra(context.getPackageName() + ".app.reload_style"))) {
            context.startActivity(new Intent(context, (Class<?>) StorageActivity.class).addFlags(268435456));
        } else {
            toast(context, DeckStrings.t(context, "settings_reloaded"));
        }
    }

    private static void toast(Context context, String str) {
        Toast.makeText(context, str, 1).show();
    }
}
