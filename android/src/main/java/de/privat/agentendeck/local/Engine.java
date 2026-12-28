package de.privat.agentendeck.local;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.AssetFileDescriptor;
import android.os.Build;
import android.os.Process;
import android.system.Os;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

final class Engine {
    static final String BOOTSTRAP_ASSET = "bootstrap/bootstrap-aarch64.tar.gz";
    static final String DECK_ASSET = "deck/deck-server.tar.gz";
    static final String MARKER = ".agdeck-bootstrap";
    /** Steht in opt/agent-deck/.version; ändert sich die Version, wird der Deck-Server neu ausgepackt. */
    static final String DECK_VERSION = BuildConfig.VERSION_NAME + "/" + BuildConfig.VERSION_CODE;
    private static final Pattern ROBUST_MARKER = Pattern.compile("^# agdeck-robust: [A-Za-z0-9._-]+ v([0-9]+)");

    interface EntryListener {
        void onEntry(int i, String str);
    }

    interface Progress {
        void update(int i, String str);
    }

    private Engine() {
    }

    static String root(Context context) {
        return "/data/data/" + context.getPackageName() + "/files";
    }

    static String prefix(Context context) {
        return root(context) + "/usr";
    }

    static String home(Context context) {
        return root(context) + "/home";
    }

    static String deckDir(Context context) {
        return prefix(context) + "/opt/agent-deck";
    }

    static File logFile(Context context) {
        return new File(home(context), ".agent-deck/engine.log");
    }

    static boolean isInstalled(Context context) {
        return new File(prefix(context), MARKER).isFile() && new File(prefix(context), "bin/bash").canExecute();
    }

    static String token(Context context) {
        SharedPreferences sharedPreferences = context.getSharedPreferences("deck", 0);
        String string = sharedPreferences.getString("token", "");
        if (string == null || string.length() < 32) {
            string = BuildConfig.DECK_TOKEN;
            if (BuildConfig.DECK_TOKEN.length() < 32) {
                byte[] bArr = new byte[24];
                new SecureRandom().nextBytes(bArr);
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < 24; i++) {
                    sb.append(String.format("%02x", Integer.valueOf(bArr[i] & 255)));
                }
                string = sb.toString();
            }
            sharedPreferences.edit().putString("token", string).putString("url", BuildConfig.SERVER_URL).apply();
        }
        return string;
    }

    static synchronized void install(Context context, final Progress progress) throws IOException {
        if (isInstalled(context)) {
            return;
        }
        File file = new File(root(context), "usr-staging");
        File file2 = new File(prefix(context));
        deleteRecursive(file);
        if (!file.mkdirs()) {
            throw new IOException("Kann " + String.valueOf(file) + " nicht anlegen");
        }
        final long jAssetLength = assetLength(context, BOOTSTRAP_ASSET);
        final CountingInput countingInput = new CountingInput(context.getAssets().open(BOOTSTRAP_ASSET));
        try {
            GZIPInputStream gZIPInputStream = new GZIPInputStream(new BufferedInputStream(countingInput, 65536), 65536);
            try {
                extractTar(gZIPInputStream, file, "usr", new EntryListener() {
                    @Override
                    public final void onEntry(int i, String str) {
                        Engine.lambda$install$0(progress, jAssetLength, countingInput, i, str);
                    }
                });
                gZIPInputStream.close();
                countingInput.close();
                new FileOutputStream(new File(file, MARKER)).close();
                deleteRecursive(file2);
                if (!file.renameTo(file2)) {
                    throw new IOException("Umbenennen fehlgeschlagen");
                }
                ensureDirs(context);
                if (progress != null) {
                    progress.update(100, "fertig");
                }
            } catch (Throwable th) {
                try {
                    gZIPInputStream.close();
                } catch (Throwable th2) {
                    th.addSuppressed(th2);
                }
                throw th;
            }
        } catch (Throwable th3) {
            try {
                countingInput.close();
            } catch (Throwable th4) {
                th3.addSuppressed(th4);
            }
            throw th3;
        }
    }

    static /* synthetic */ void lambda$install$0(Progress progress, long j, CountingInput countingInput, int i, String str) {
        if (progress != null && j > 0 && (i & 63) == 0) {
            progress.update((int) Math.min(99L, (countingInput.count * 100) / j), str);
        }
    }

    static void ensureDirs(Context context) {
        String[] strArr = {home(context), prefix(context) + "/tmp", home(context) + "/.agent-deck", "/data/data/" + context.getPackageName() + "/cache/apt/archives/partial"};
        for (int i = 0; i < 4; i++) {
            new File(strArr[i]).mkdirs();
        }
        File file = new File(home(context), ".bashrc");
        if (!file.exists()) {
            try {
                FileOutputStream fileOutputStream = new FileOutputStream(file);
                try {
                    fileOutputStream.write("# Agent Deck\nexport PS1='\\[\\e[1;36m\\]\\w\\[\\e[0m\\] \\$ '\n".getBytes(StandardCharsets.UTF_8));
                    fileOutputStream.close();
                } catch (Throwable th) {
                    try {
                        fileOutputStream.close();
                    } catch (Throwable th2) {
                        th.addSuppressed(th2);
                    }
                    throw th;
                }
            } catch (IOException e) {
            }
        }
    }

    static synchronized void deployDeck(Context context) throws IOException {
        File file = new File(deckDir(context));
        File file2 = new File(file, ".version");
        if (file2.isFile() && DECK_VERSION.equals(readSmall(file2))) {
            return;
        }
        File file3 = new File(file.getPath() + ".new");
        deleteRecursive(file3);
        file3.mkdirs();
        GZIPInputStream gZIPInputStream = new GZIPInputStream(new BufferedInputStream(context.getAssets().open(DECK_ASSET), 65536));
        try {
            extractTar(gZIPInputStream, file3, null, null);
            gZIPInputStream.close();
            FileOutputStream fileOutputStream = new FileOutputStream(new File(file3, ".version"));
            try {
                fileOutputStream.write(DECK_VERSION.getBytes(StandardCharsets.UTF_8));
                fileOutputStream.close();
                deleteRecursive(file);
                file.getParentFile().mkdirs();
                if (!file3.renameTo(file)) {
                    throw new IOException("Deck-Server konnte nicht installiert werden");
                }
            } catch (Throwable th) {
                try {
                    fileOutputStream.close();
                } catch (Throwable th2) {
                    th.addSuppressed(th2);
                }
                throw th;
            }
        } catch (Throwable th3) {
            try {
                gZIPInputStream.close();
            } catch (Throwable th4) {
                th3.addSuppressed(th4);
            }
            throw th3;
        }
    }

    /**
     * Synchronisiert die mitgelieferten Robustheits-Skripte (deck-heal, deck-agents, Starter)
     * nach ~/.local/share/agent-deck-robust, ohne neuere lokale Versionen zu überschreiben,
     * und liefert bei Änderungen oder frischer Installation den nötigen Lauf von deck-heal --quiet, sonst null.
     */
    static synchronized Runnable deployRobust(Context context) {
        File srcRoot = new File(deckDir(context), "robust");
        if (!srcRoot.isDirectory()) {
            return null;
        }
        File dstRoot = new File(home(context), ".local/share/agent-deck-robust");
        File dstFiles = new File(dstRoot, "files");
        dstFiles.mkdirs();

        boolean changed = false;
        File srcHeal = new File(srcRoot, "deck-heal");
        File dstHeal = new File(dstRoot, "deck-heal");
        try {
            if (syncRobustFile(srcHeal, dstHeal, 0755)) {
                changed = true;
            }
            File srcFiles = new File(srcRoot, "files");
            File[] list = srcFiles.isDirectory() ? srcFiles.listFiles() : null;
            if (list != null) {
                for (File f : list) {
                    if (f.isFile() && syncRobustFile(f, new File(dstFiles, f.getName()), 0644)) {
                        changed = true;
                    }
                }
            }
        } catch (IOException ignored) {
        }

        boolean needsHeal = changed
            || !new File(prefix(context), "bin/deck-heal").exists()
            || !new File(prefix(context), "bin/deck-browser").exists()
            || !new File(prefix(context), "bin/deck-models").exists()
            || !new File(prefix(context), "libexec/agdeck/preload.sh").exists()
            || !new File(prefix(context), "libexec/agdeck/agdeck-mic").exists()
            || !new File(home(context), ".local/bin/pw-cat").exists();
        if (!needsHeal || !dstHeal.isFile()) {
            return null;
        }
        return () -> {
            chmod(dstHeal, 0755);
            try {
                File log = logFile(context);
                if (log.getParentFile() != null) {
                    log.getParentFile().mkdirs();
                }
                ProcessBuilder pb = new ProcessBuilder(prefix(context) + "/bin/bash", dstHeal.getPath(), "--quiet")
                    .directory(new File(home(context)))
                    .redirectErrorStream(true)
                    .redirectOutput(ProcessBuilder.Redirect.appendTo(log));
                applyEnv(pb, context);
                java.lang.Process p = pb.start();
                if (!p.waitFor(60, TimeUnit.SECONDS)) {
                    p.destroyForcibly();
                }
            } catch (Exception ignored) {
            }
        };
    }

    /** Was der Server zum Starten braucht, ist schon da – der Rest der Umgebung darf nebenher repariert werden. */
    static boolean canStartBeforeHeal(Context context) {
        return new File(prefix(context), "libexec/agdeck/preload.sh").exists()
            && new File(prefix(context), "bin/node").exists()
            && new File(prefix(context), "bin/tmux").exists();
    }

    private static boolean syncRobustFile(File src, File dst, int mode) throws IOException {
        if (!src.isFile()) {
            return false;
        }
        int want = robustVersion(src);
        int have = robustVersion(dst);
        if (dst.isFile() && (want <= 0 || have >= want)) {
            return false;
        }
        File parent = dst.getParentFile();
        if (parent != null) {
            parent.mkdirs();
        }
        File tmp = new File(dst.getPath() + ".agdeck-tmp");
        copyFile(src, tmp);
        chmod(tmp, mode);
        if (!tmp.renameTo(dst)) {
            tmp.delete();
            throw new IOException("Kann " + dst + " nicht aktualisieren");
        }
        return true;
    }

    private static int robustVersion(File file) {
        if (file == null || !file.isFile()) {
            return 0;
        }
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8))) {
            for (int i = 0; i < 3; i++) {
                String line = br.readLine();
                if (line == null) {
                    break;
                }
                Matcher m = ROBUST_MARKER.matcher(line);
                if (m.find()) {
                    return Integer.parseInt(m.group(1));
                }
            }
        } catch (Exception ignored) {
        }
        return 0;
    }

    static Map<String, String> env(Context context) {
        String strPrefix = prefix(context);
        String strHome = home(context);
        String packageName = context.getPackageName();
        TreeMap treeMap = new TreeMap();
        String[] strArr = {"ANDROID_ROOT", "ANDROID_DATA", "ANDROID_ART_ROOT", "ANDROID_I18N_ROOT", "ANDROID_TZDATA_ROOT", "ANDROID_RUNTIME_ROOT", "BOOTCLASSPATH", "DEX2OATBOOTCLASSPATH", "SYSTEMSERVERCLASSPATH", "ANDROID_ASSETS", "ANDROID_STORAGE", "EXTERNAL_STORAGE", "ASEC_MOUNTPOINT"};
        for (int i = 0; i < 13; i++) {
            String str = strArr[i];
            String str2 = System.getenv(str);
            if (str2 != null) {
                treeMap.put(str, str2);
            }
        }
        treeMap.putIfAbsent("EXTERNAL_STORAGE", "/sdcard");
        treeMap.put("HOME", strHome);
        treeMap.put("PREFIX", strPrefix);
        treeMap.put("TMPDIR", strPrefix + "/tmp");
        treeMap.put("PATH", strPrefix + "/bin");
        treeMap.put("SHELL", strPrefix + "/bin/bash");
        treeMap.put("LANG", "en_US.UTF-8");
        treeMap.put("TERM", "xterm-256color");
        treeMap.put("COLORTERM", "truecolor");
        String str3 = strPrefix + "/lib/libtermux-exec-ld-preload.so";
        if (!new File(str3).exists()) {
            str3 = strPrefix + "/lib/libtermux-exec.so";
        }
        if (new File(str3).exists()) {
            treeMap.put("LD_PRELOAD", str3);
        }
        treeMap.put("TERMUX_VERSION", BuildConfig.VERSION_NAME);
        treeMap.put("TERMUX_APK_RELEASE", "AGENT_DECK");
        treeMap.put("TERMUX_MAIN_PACKAGE_FORMAT", "debian");
        treeMap.put("TERMUX_IS_DEBUGGABLE_BUILD", "0");
        treeMap.put("TERMUX__PREFIX", strPrefix);
        treeMap.put("TERMUX__ROOTFS", root(context));
        treeMap.put("TERMUX__ROOTFS_DIR", root(context));
        treeMap.put("TERMUX__HOME", strHome);
        treeMap.put("TERMUX_APP__PACKAGE_NAME", packageName);
        treeMap.put("TERMUX_APP__DATA_DIR", "/data/user/" + (Process.myUid() / 100000) + "/" + packageName);
        treeMap.put("TERMUX_APP__LEGACY_DATA_DIR", "/data/data/" + packageName);
        treeMap.put("TERMUX__USER_ID", String.valueOf(Process.myUid() / 100000));
        treeMap.put("TERMUX_APP_PID", String.valueOf(Process.myPid()));
        treeMap.put("ANDROID__BUILD_VERSION_SDK", String.valueOf(Build.VERSION.SDK_INT));
        String small = readSmall(new File("/proc/self/attr/current"));
        if (small != null && !small.isEmpty()) {
            treeMap.put("TERMUX__SE_PROCESS_CONTEXT", small.trim().replace("\u0000", ""));
        }
        treeMap.put("DECK_PORT", String.valueOf(BuildConfig.DECK_PORT));
        treeMap.put("DECK_PREVIEW_PORT", String.valueOf(BuildConfig.DECK_PREVIEW_PORT));
        treeMap.put("DECK_TOKEN", token(context));
        treeMap.put("DECK_STATE", strHome + "/.agent-deck");
        treeMap.put("DECK_VERSION", BuildConfig.VERSION_NAME);
        treeMap.put("DECK_DEV_EXEC", BuildConfig.DEV_BUILD ? "1" : "0");
        return treeMap;
    }

    static void applyEnv(ProcessBuilder processBuilder, Context context) {
        Map<String, String> mapEnvironment = processBuilder.environment();
        mapEnvironment.clear();
        mapEnvironment.putAll(env(context));
    }

    static List<String> serverCommand(Context context) {
        ArrayList arrayList = new ArrayList();
        arrayList.add(prefix(context) + "/bin/node");
        arrayList.add(deckDir(context) + "/server/server.mjs");
        return arrayList;
    }

    static void startService(Context context) {
        context.startForegroundService(new Intent().setClassName(context, context.getPackageName() + ".app.TermuxService"));
    }

    static void extractTar(InputStream inputStream, File file, String str, EntryListener entryListener) throws IOException {
        String str2;
        int i;
        String str3;
        byte[] bArr = new byte[512];
        byte[] bArr2 = new byte[65536];
        String canonicalPath = file.getCanonicalPath();
        ArrayList<String[]> arrayList = new ArrayList();
        int i2 = 0;
        int i3 = 0;
        String str4 = null;
        String str5 = null;
        while (readFully(inputStream, bArr) && !isZero(bArr)) {
            String str6 = str4 != null ? str4 : str(bArr, i2, 100);
            String str7 = str(bArr, 257, 6);
            if (str4 != null || !str7.startsWith("ustar")) {
                str2 = str4;
            } else {
                String str8 = str(bArr, 345, 155);
                if (str8.isEmpty()) {
                    str2 = str4;
                } else {
                    str2 = str4;
                    if (!"ustar  ".equals(str(bArr, 257, 8))) {
                        str6 = str8 + "/" + str6;
                    }
                }
            }
            if (str5 != null) {
                str3 = str5;
                i = 100;
            } else {
                i = 100;
                str3 = str(bArr, 157, 100);
            }
            String str9 = str5;
            int i4 = i3;
            int iOctal = (int) octal(bArr, i, 8);
            long jOctal = octal(bArr, 124, 12);
            char c = (char) bArr[156];
            bArr = bArr;
            if (c == 'L' || c == 'K') {
                byte[] bArr3 = new byte[(int) jOctal];
                if (readFully(inputStream, bArr3)) {
                    skip(inputStream, pad(jOctal));
                    String str10 = new String(bArr3, StandardCharsets.UTF_8);
                    int iIndexOf = str10.indexOf(0);
                    if (iIndexOf >= 0) {
                        str10 = str10.substring(0, iIndexOf);
                    }
                    if (c == 'L') {
                        str4 = str10;
                        i2 = 0;
                        str5 = str9;
                        i3 = i4;
                    } else {
                        str5 = str10;
                        i2 = 0;
                        i3 = i4;
                        str4 = str2;
                    }
                } else {
                    throw new IOException("tar abgeschnitten");
                }
            } else {
                String strStrip = strip(str6, str);
                if (strStrip == null || strStrip.isEmpty()) {
                    skip(inputStream, jOctal + pad(jOctal));
                    i3 = i4;
                    str4 = null;
                    i2 = 0;
                    str5 = null;
                } else {
                    File file2 = new File(file, strStrip);
                    String canonicalPath2 = file2.getParentFile().getCanonicalPath();
                    if (!canonicalPath2.equals(canonicalPath) && !canonicalPath2.startsWith(canonicalPath + "/")) {
                        throw new IOException("Unsicherer Pfad: " + str6);
                    }
                    switch (c) {
                        case 0:
                        case '0':
                        case '7':
                            file2.getParentFile().mkdirs();
                            FileOutputStream fileOutputStream = new FileOutputStream(file2);
                            long j = jOctal;
                            while (j > 0) {
                                try {
                                    int i5 = inputStream.read(bArr2, 0, (int) Math.min(65536L, j));
                                    if (i5 < 0) {
                                        throw new IOException("tar abgeschnitten bei " + strStrip);
                                    }
                                    fileOutputStream.write(bArr2, 0, i5);
                                    j -= (long) i5;
                                } catch (Throwable th) {
                                    try {
                                        fileOutputStream.close();
                                        throw th;
                                    } catch (Throwable th2) {
                                        th.addSuppressed(th2);
                                        throw th;
                                    }
                                }
                            }
                            fileOutputStream.close();
                            skip(inputStream, pad(jOctal));
                            chmod(file2, iOctal);
                            break;
                        case '1':
                            String strStrip2 = strip(str3, str);
                            if (strStrip2 != null) {
                                str3 = strStrip2;
                            }
                            File file3 = new File(file, str3);
                            file2.getParentFile().mkdirs();
                            file2.delete();
                            try {
                                Os.link(file3.getPath(), file2.getPath());
                            } catch (Exception e) {
                                copyFile(file3, file2);
                                chmod(file2, iOctal);
                            }
                            break;
                        case '2':
                            file2.getParentFile().mkdirs();
                            file2.delete();
                            try {
                                Os.symlink(str3, file2.getPath());
                            } catch (Exception e2) {
                                throw new IOException("symlink " + strStrip + ": " + String.valueOf(e2));
                            }
                            break;
                        case '5':
                            file2.mkdirs();
                            arrayList.add(new String[]{file2.getPath(), String.valueOf(iOctal)});
                            break;
                        default:
                            skip(inputStream, jOctal + pad(jOctal));
                            break;
                    }
                    if (entryListener != null) {
                        i3 = i4 + 1;
                        entryListener.onEntry(i3, strStrip);
                    } else {
                        i3 = i4;
                    }
                    str4 = null;
                    i2 = 0;
                    str5 = null;
                }
            }
        }
        for (String[] strArr : arrayList) {
            chmod(new File(strArr[i2]), Integer.parseInt(strArr[1]) | 448);
        }
    }

    private static String strip(String str, String str2) {
        while (str.startsWith("./")) {
            str = str.substring(2);
        }
        if (str2 == null) {
            return str;
        }
        if (str.equals(str2) || str.equals(str2 + "/")) {
            return "";
        }
        if (str.startsWith(str2 + "/")) {
            return str.substring(str2.length() + 1);
        }
        return null;
    }

    private static void chmod(File file, int i) {
        try {
            Os.chmod(file.getPath(), i & 4095);
        } catch (Exception e) {
        }
    }

    private static long pad(long j) {
        long j2 = j % 512;
        if (j2 == 0) {
            return 0L;
        }
        return 512 - j2;
    }

    private static boolean isZero(byte[] bArr) {
        for (byte b : bArr) {
            if (b != 0) {
                return false;
            }
        }
        return true;
    }

    private static String str(byte[] bArr, int i, int i2) {
        int i3 = i;
        while (i3 < i + i2 && bArr[i3] != 0) {
            i3++;
        }
        return new String(bArr, i, i3 - i, StandardCharsets.UTF_8);
    }

    private static long octal(byte[] bArr, int i, int i2) {
        long j = 0;
        for (int i3 = i; i3 < i + i2; i3++) {
            byte b = bArr[i3];
            if (b == 0 || b == 32) {
                if (j != 0) {
                    break;
                }
            } else {
                if (b < 48 || b > 55) {
                    break;
                }
                j = (j * 8) + ((long) (b - 48));
            }
        }
        return j;
    }

    private static boolean readFully(InputStream inputStream, byte[] bArr) throws IOException {
        int i = 0;
        while (i < bArr.length) {
            int i2 = inputStream.read(bArr, i, bArr.length - i);
            if (i2 < 0) {
                if (i == 0) {
                    return false;
                }
                throw new IOException("tar abgeschnitten");
            }
            i += i2;
        }
        return true;
    }

    private static void skip(InputStream inputStream, long j) throws IOException {
        byte[] bArr = new byte[8192];
        while (j > 0) {
            int i = inputStream.read(bArr, 0, (int) Math.min(8192L, j));
            if (i < 0) {
                throw new IOException("tar abgeschnitten");
            }
            j -= (long) i;
        }
    }

    private static void copyFile(File from, File to) throws IOException {
        try (FileInputStream in = new FileInputStream(from); FileOutputStream out = new FileOutputStream(to)) {
            byte[] buffer = new byte[65536];
            int n;
            while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
        }
    }

    static void deleteRecursive(File file) {
        File[] fileArrListFiles;
        if (file != null) {
            if (!file.exists() && !isSymlink(file)) {
                return;
            }
            if (file.isDirectory() && !isSymlink(file) && (fileArrListFiles = file.listFiles()) != null) {
                for (File file2 : fileArrListFiles) {
                    deleteRecursive(file2);
                }
            }
            file.delete();
        }
    }

    private static boolean isSymlink(File file) {
        try {
            return Os.lstat(file.getPath()).st_mode / 4096 == 10;
        } catch (Exception e) {
            return false;
        }
    }

    static String readSmall(File file) {
        try {
            FileInputStream fileInputStream = new FileInputStream(file);
            try {
                byte[] bArr = new byte[4096];
                int i = fileInputStream.read(bArr);
                String strTrim = i <= 0 ? "" : new String(bArr, 0, i, StandardCharsets.UTF_8).trim();
                fileInputStream.close();
                return strTrim;
            } catch (Throwable th) {
                try {
                    fileInputStream.close();
                } catch (Throwable th2) {
                    th.addSuppressed(th2);
                }
                throw th;
            }
        } catch (IOException e) {
            return null;
        }
    }

    private static long assetLength(Context context, String str) {
        try {
            AssetFileDescriptor assetFileDescriptorOpenFd = context.getAssets().openFd(str);
            try {
                long length = assetFileDescriptorOpenFd.getLength();
                if (assetFileDescriptorOpenFd != null) {
                    assetFileDescriptorOpenFd.close();
                }
                return length;
            } catch (Throwable th) {
                if (assetFileDescriptorOpenFd != null) {
                    try {
                        assetFileDescriptorOpenFd.close();
                    } catch (Throwable th2) {
                        th.addSuppressed(th2);
                    }
                }
                throw th;
            }
        } catch (IOException e) {
            return -1L;
        }
    }

    static final class CountingInput extends FilterInputStream {
        long count;

        CountingInput(InputStream inputStream) {
            super(inputStream);
        }

        @Override // java.io.FilterInputStream, java.io.InputStream
        public int read() throws IOException {
            int i = super.read();
            if (i >= 0) {
                this.count++;
            }
            return i;
        }

        @Override // java.io.FilterInputStream, java.io.InputStream
        public int read(byte[] bArr, int i, int i2) throws IOException {
            int i3 = super.read(bArr, i, i2);
            if (i3 > 0) {
                this.count += (long) i3;
            }
            return i3;
        }
    }
}
