package de.privat.agentendeck.local;

import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;
import org.json.JSONArray;
import org.json.JSONObject;

public final class DeckWidgetService extends RemoteViewsService {
    @Override
    public RemoteViewsService.RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new Factory(getApplicationContext());
    }

    private static final class Factory implements RemoteViewsService.RemoteViewsFactory {
        private final Context c;
        private JSONArray list = new JSONArray();

        Factory(Context context) {
            this.c = context;
        }

        @Override
        public void onCreate() {
        }

        @Override
        public void onDataSetChanged() {
            JSONArray jSONArraySessions = DeckWidget.sessions(this.c);
            if (jSONArraySessions == null) {
                jSONArraySessions = new JSONArray();
            }
            this.list = jSONArraySessions;
        }

        @Override
        public void onDestroy() {
        }

        @Override
        public int getCount() {
            return this.list.length();
        }

        @Override
        public RemoteViews getViewAt(int i) {
            JSONObject jSONObjectOptJSONObject = this.list.optJSONObject(i);
            if (jSONObjectOptJSONObject == null) {
                return null;
            }
            return DeckWidget.item(this.c, jSONObjectOptJSONObject, System.currentTimeMillis());
        }

        @Override
        public RemoteViews getLoadingView() {
            return null;
        }

        @Override
        public int getViewTypeCount() {
            return 1;
        }

        @Override
        public long getItemId(int i) {
            JSONObject jSONObjectOptJSONObject = this.list.optJSONObject(i);
            if (jSONObjectOptJSONObject != null) {
                i = jSONObjectOptJSONObject.optString("id").hashCode();
            }
            return i;
        }

        @Override
        public boolean hasStableIds() {
            return true;
        }
    }
}
