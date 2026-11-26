package de.privat.agentendeck.local;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if ("android.intent.action.BOOT_COMPLETED".equals(intent.getAction()) && context.getSharedPreferences("deck", 0).getBoolean("autostart", true) && Engine.isInstalled(context)) {
            try {
                Engine.startService(context);
            } catch (Exception e) {
            }
        }
    }
}
