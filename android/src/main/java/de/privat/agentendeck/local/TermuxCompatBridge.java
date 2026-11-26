package de.privat.agentendeck.local;

import android.content.Context;
import android.content.Intent;

public final class TermuxCompatBridge {
    private TermuxCompatBridge() {
    }

    public static void open(Context context, Intent intent) {
        TermuxCompat.open(context, intent);
    }

    public static void reloadStyle(Context context, Intent intent) {
        TermuxCompat.reloadStyle(context, intent);
    }
}
