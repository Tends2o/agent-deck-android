package de.privat.agentendeck.local;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;

public final class OpenFiles extends ContentProvider {
    @Override
    public boolean onCreate() {
        return true;
    }

    static Uri uriFor(String str, File file) {
        return new Uri.Builder().scheme("content").authority(str).path(file.getAbsolutePath()).build();
    }

    private File file(Uri uri) throws FileNotFoundException {
        try {
            File canonicalFile = new File(uri.getPath()).getCanonicalFile();
            String path = canonicalFile.getPath();
            if (!(path.startsWith(new StringBuilder().append(new File(Engine.root(getContext())).getCanonicalPath()).append("/").toString()) || path.startsWith("/storage/") || path.startsWith("/sdcard/")) || !canonicalFile.isFile()) {
                throw new FileNotFoundException(path);
            }
            return canonicalFile;
        } catch (IOException e) {
            throw new FileNotFoundException(String.valueOf(uri));
        }
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String str) throws FileNotFoundException {
        return ParcelFileDescriptor.open(file(uri), 268435456);
    }

    @Override
    public String getType(Uri uri) {
        String mimeTypeFromExtension = MimeTypeMap.getSingleton().getMimeTypeFromExtension(MimeTypeMap.getFileExtensionFromUrl(uri.toString()).toLowerCase());
        return mimeTypeFromExtension == null ? "application/octet-stream" : mimeTypeFromExtension;
    }

    @Override
    public Cursor query(Uri uri, String[] strArr, String str, String[] strArr2, String str2) {
        try {
            File file = file(uri);
            MatrixCursor matrixCursor = new MatrixCursor(new String[]{"_display_name", "_size"});
            matrixCursor.addRow(new Object[]{file.getName(), Long.valueOf(file.length())});
            return matrixCursor;
        } catch (Exception e) {
            return null;
        }
    }

    @Override
    public Uri insert(Uri uri, ContentValues contentValues) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int delete(Uri uri, String str, String[] strArr) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues contentValues, String str, String[] strArr) {
        return 0;
    }
}
