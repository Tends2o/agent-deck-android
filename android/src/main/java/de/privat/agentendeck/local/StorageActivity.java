package de.privat.agentendeck.local;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.system.Os;
import android.widget.Toast;
import java.io.File;

public final class StorageActivity extends Activity {
    private boolean askedAllFiles;

    @Override
    protected void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        if (checkSelfPermission("android.permission.WRITE_EXTERNAL_STORAGE") != 0) {
            requestPermissions(new String[]{"android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"}, 1);
        } else {
            next();
        }
    }

    @Override
    public void onRequestPermissionsResult(int i, String[] strArr, int[] iArr) {
        next();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (this.askedAllFiles) {
            this.askedAllFiles = false;
            finishSetup();
        }
    }

    private void next() {
        if (Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
            try {
                this.askedAllFiles = true;
                startActivity(new Intent("android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION", Uri.parse("package:" + getPackageName())));
                return;
            } catch (Exception e) {
                this.askedAllFiles = false;
            }
        }
        finishSetup();
    }

    private void finishSetup() {
        File file = new File(Engine.home(this), "storage");
        file.mkdirs();
        String[][] strArr = {new String[]{"shared", "/storage/emulated/0"}, new String[]{"downloads", "/storage/emulated/0/Download"}, new String[]{"dcim", "/storage/emulated/0/DCIM"}, new String[]{"pictures", "/storage/emulated/0/Pictures"}, new String[]{"music", "/storage/emulated/0/Music"}, new String[]{"movies", "/storage/emulated/0/Movies"}, new String[]{"documents", "/storage/emulated/0/Documents"}};
        for (int i = 0; i < 7; i++) {
            String[] strArr2 = strArr[i];
            File file2 = new File(file, strArr2[0]);
            file2.delete();
            try {
                Os.symlink(strArr2[1], file2.getPath());
            } catch (Exception e) {
            }
        }
        Toast.makeText(this, DeckStrings.t(this, new File("/storage/emulated/0").canRead() ? "storage_connected" : "storage_denied"), 1).show();
        finish();
    }
}
