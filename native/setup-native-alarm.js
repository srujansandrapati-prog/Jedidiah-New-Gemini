import fs from 'node:fs';
import path from 'node:path';

const APP_PKG = 'com.srujan.jonathan';
const PKG_PATH = APP_PKG.replace(/\./g, '/');
const ANDROID_MAIN = path.join('android', 'app', 'src', 'main');
const JAVA_ROOT = path.join(ANDROID_MAIN, 'java', PKG_PATH);
const ALARM_DIR = path.join(JAVA_ROOT, 'alarm');
const MANIFEST_PATH = path.join(ANDROID_MAIN, 'AndroidManifest.xml');
const MAIN_ACTIVITY_PATH = path.join(JAVA_ROOT, 'MainActivity.java');

if (!fs.existsSync(ANDROID_MAIN)) {
  console.error('[setup-native-alarm] android/ folder not found. Run "npx cap add android" first.');
  process.exit(1);
}

fs.mkdirSync(ALARM_DIR, { recursive: true });

const JAVA_FILES = {
  'AlarmStorage.java': `package ${APP_PKG}.alarm;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Set;

public class AlarmStorage {
    private static final String PREF = "jedidiah_alarms_pref";
    private static final String KEY_ALARMS = "alarms_json";
    private static final String KEY_RINGING = "ringing_alarm_json";

    public static void saveAlarms(Context ctx, String alarmsJson) {
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_ALARMS, alarmsJson == null ? "[]" : alarmsJson)
            .apply();
    }

    public static String getAlarmsJson(Context ctx) {
        return ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
            .getString(KEY_ALARMS, "[]");
    }

    public static void setRingingAlarm(Context ctx, String alarmJson) {
        SharedPreferences.Editor ed = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit();
        if (alarmJson == null || alarmJson.isEmpty()) ed.remove(KEY_RINGING);
        else ed.putString(KEY_RINGING, alarmJson);
        ed.apply();
    }

    public static String getRingingAlarm(Context ctx) {
        return ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY_RINGING, null);
    }

    public static JSONObject findAlarmById(Context ctx, String id) {
        try {
            JSONArray arr = new JSONArray(getAlarmsJson(ctx));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.getJSONObject(i);
                if (id.equals(obj.optString("id"))) return obj;
            }
        } catch (Exception ignored) {}
        return null;
    }

    public static long computeNextTriggerMillis(int hour, int minute, JSONArray daysArr) {
        Set<Integer> allowedDays = new HashSet<>();
        if (daysArr != null && daysArr.length() > 0) {
            for (int i = 0; i < daysArr.length(); i++) {
                int calDay = mapDayName(daysArr.optString(i));
                if (calDay != -1) allowedDays.add(calDay);
            }
        }
        if (allowedDays.isEmpty()) {
            for (int d = Calendar.SUNDAY; d <= Calendar.SATURDAY; d++) allowedDays.add(d);
        }

        long now = System.currentTimeMillis();
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);

        for (int offset = 0; offset <= 7; offset++) {
            Calendar cand = (Calendar) cal.clone();
            cand.add(Calendar.DAY_OF_YEAR, offset);
            if (allowedDays.contains(cand.get(Calendar.DAY_OF_WEEK)) && cand.getTimeInMillis() > now + 1500) {
                return cand.getTimeInMillis();
            }
        }
        return now + 86400000L;
    }

    private static int mapDayName(String d) {
        if (d == null) return -1;
        switch (d) {
            case "Sun": return Calendar.SUNDAY;
            case "Mon": return Calendar.MONDAY;
            case "Tue": return Calendar.TUESDAY;
            case "Wed": return Calendar.WEDNESDAY;
            case "Thu": return Calendar.THURSDAY;
            case "Fri": return Calendar.FRIDAY;
            case "Sat": return Calendar.SATURDAY;
            default: return -1;
        }
    }
}
`,

  'AlarmScheduler.java': `package ${APP_PKG}.alarm;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;

public class AlarmScheduler {
    public static int requestCodeFor(String id) {
        return Math.abs(id.hashCode() % 900000) + 1000;
    }

    public static void rescheduleAll(Context ctx) {
        try {
            JSONArray arr = new JSONArray(AlarmStorage.getAlarmsJson(ctx));
            for (int i = 0; i < arr.length(); i++) scheduleSingle(ctx, arr.getJSONObject(i));
        } catch (Exception e) { e.printStackTrace(); }
    }

    public static void cancelAllStored(Context ctx) {
        try {
            JSONArray arr = new JSONArray(AlarmStorage.getAlarmsJson(ctx));
            for (int i = 0; i < arr.length(); i++) cancelById(ctx, arr.getJSONObject(i).optString("id"));
        } catch (Exception ignored) {}
    }

    public static void scheduleSingle(Context ctx, JSONObject alarm) {
        String id = alarm.optString("id");
        if (id.isEmpty()) return;
        int hour = alarm.optInt("hour", 6);
        int minute = alarm.optInt("minute", 0);
        long triggerAt = AlarmStorage.computeNextTriggerMillis(hour, minute, alarm.optJSONArray("days"));
        scheduleAtMillis(ctx, id, alarm.toString(), triggerAt, true);
    }

    public static void scheduleAtMillis(Context ctx, String id, String alarmJson, long triggerAtMillis, boolean recurring) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        Intent intent = new Intent(ctx, AlarmReceiver.class);
        intent.setAction(AlarmReceiver.ACTION_ALARM_FIRE);
        intent.putExtra("alarm_id", id);
        intent.putExtra("alarm_json", alarmJson);
        intent.putExtra("recurring", recurring);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, requestCodeFor(id), intent, flags);

        Intent showIntent = new Intent(ctx, ${APP_PKG}.MainActivity.class);
        PendingIntent showPi = PendingIntent.getActivity(ctx, requestCodeFor(id) + 1, showIntent, flags);

        AlarmManager.AlarmClockInfo info = new AlarmManager.AlarmClockInfo(triggerAtMillis, showPi);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
        } else {
            am.setAlarmClock(info, pi);
        }
    }

    public static void cancelById(Context ctx, String id) {
        if (id == null || id.isEmpty()) return;
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        Intent intent = new Intent(ctx, AlarmReceiver.class);
        intent.setAction(AlarmReceiver.ACTION_ALARM_FIRE);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, requestCodeFor(id), intent, flags);
        am.cancel(pi);
        pi.cancel();
    }
}
`,

  'AlarmForegroundService.java': `package ${APP_PKG}.alarm;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.VibrationEffect;
import android.os.Vibrator;
import androidx.core.app.NotificationCompat;
import org.json.JSONObject;

public class AlarmForegroundService extends Service {
    public static final String ACTION_START = "com.srujan.jonathan.ACTION_START_ALARM";
    public static final String ACTION_STOP = "com.srujan.jonathan.ACTION_STOP_ALARM";
    private static final String CHANNEL_ID = "jedidiah_strict_alarm_channel";
    private static final int NOTIF_ID = 4401;

    private MediaPlayer player;
    private Vibrator vibrator;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;

        if (ACTION_STOP.equals(action)) {
            AlarmStorage.setRingingAlarm(this, null);
            stopAudioAndVibration();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
            stopSelf();
            return START_NOT_STICKY;
        }

        String alarmJson = intent != null ? intent.getStringExtra("alarm_json") : null;
        if (alarmJson == null) alarmJson = AlarmStorage.getRingingAlarm(this);
        if (alarmJson == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        AlarmStorage.setRingingAlarm(this, alarmJson);
        String title = "Jedidiah Strict Alarm";
        try {
            title = new JSONObject(alarmJson).optString("title", title);
        } catch (Exception ignored) {}

        createChannel();
        Notification notif = buildNotification(title, alarmJson);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        startAudioAndVibration();
        return START_REDELIVER_INTENT;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Jedidiah Strict Alarms", NotificationManager.IMPORTANCE_HIGH
            );
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            ch.setBypassDnd(true);
            ch.setSound(null, null);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String title, String alarmJson) {
        Intent fullIntent = new Intent(this, ${APP_PKG}.MainActivity.class);
        fullIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        fullIntent.putExtra("alarm_json", alarmJson);

        PendingIntent fullPi = PendingIntent.getActivity(
            this, NOTIF_ID, fullIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(title)
            .setContentText("Solve the challenge inside Jedidiah to stop.")
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setFullScreenIntent(fullPi, true)
            .setContentIntent(fullPi)
            .build();

        n.flags |= Notification.FLAG_NO_CLEAR | Notification.FLAG_ONGOING_EVENT;
        return n;
    }

    private void startAudioAndVibration() {
        stopAudioAndVibration();
        try {
            Uri tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (tone == null) tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);

            player = new MediaPlayer();
            player.setDataSource(this, tone);
            player.setAudioAttributes(
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            );
            player.setLooping(true);
            player.prepare();
            player.start();
        } catch (Exception e) { e.printStackTrace(); }

        try {
            vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null && vibrator.hasVibrator()) {
                long[] pattern = {0, 800, 400, 800, 400};
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
                } else {
                    vibrator.vibrate(pattern, 0);
                }
            }
        } catch (Exception ignored) {}
    }

    private void stopAudioAndVibration() {
        if (player != null) {
            try { if (player.isPlaying()) player.stop(); player.release(); } catch (Exception ignored) {}
            player = null;
        }
        if (vibrator != null) {
            try { vibrator.cancel(); } catch (Exception ignored) {}
        }
    }

    @Override
    public void onDestroy() { stopAudioAndVibration(); super.onDestroy(); }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
`,

  'AlarmReceiver.java': `package ${APP_PKG}.alarm;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.PowerManager;
import org.json.JSONObject;

public class AlarmReceiver extends BroadcastReceiver {
    public static final String ACTION_ALARM_FIRE = "com.srujan.jonathan.ACTION_ALARM_FIRE";

    @Override
    public void onReceive(Context context, Intent intent) {
        String alarmId = intent.getStringExtra("alarm_id");
        String alarmJson = intent.getStringExtra("alarm_json");
        boolean recurring = intent.getBooleanExtra("recurring", true);

        if (alarmJson == null && alarmId != null) {
            JSONObject stored = AlarmStorage.findAlarmById(context, alarmId);
            if (stored != null) alarmJson = stored.toString();
        }
        if (alarmJson == null) return;

        AlarmStorage.setRingingAlarm(context, alarmJson);

        if (recurring) {
            try { AlarmScheduler.scheduleSingle(context, new JSONObject(alarmJson)); } catch (Exception ignored) {}
        }

        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jedidiah:alarm_wake");
            wl.acquire(10000L);
        }

        Intent svc = new Intent(context, AlarmForegroundService.class);
        svc.setAction(AlarmForegroundService.ACTION_START);
        svc.putExtra("alarm_json", alarmJson);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(svc);
        else context.startService(svc);

        Intent ui = new Intent(context, ${APP_PKG}.MainActivity.class);
        ui.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        ui.putExtra("alarm_json", alarmJson);
        try { context.startActivity(ui); } catch (Exception ignored) {}
    }
}
`,

  'BootReceiver.java': `package ${APP_PKG}.alarm;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        AlarmScheduler.rescheduleAll(context);

        String pendingRinging = AlarmStorage.getRingingAlarm(context);
        if (pendingRinging != null && !pendingRinging.isEmpty()) {
            Intent svc = new Intent(context, AlarmForegroundService.class);
            svc.setAction(AlarmForegroundService.ACTION_START);
            svc.putExtra("alarm_json", pendingRinging);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(svc);
            else context.startService(svc);
        }
    }
}
`,

  'JonathanAlarmPlugin.java': `package ${APP_PKG}.alarm;

import android.app.AlarmManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "JonathanAlarm")
public class JonathanAlarmPlugin extends Plugin {
    private static JonathanAlarmPlugin activeInstance;

    @Override
    public void load() { activeInstance = this; }

    public static void dispatchTriggered(String alarmJson) {
        if (activeInstance != null && alarmJson != null) {
            JSObject data = new JSObject();
            data.put("alarm", alarmJson);
            activeInstance.notifyListeners("alarmTriggered", data, true);
        }
    }

    @PluginMethod
    public void syncAlarms(PluginCall call) {
        String alarmsJson = call.getString("alarms", "[]");
        Context ctx = getContext();
        AlarmScheduler.cancelAllStored(ctx);
        AlarmStorage.saveAlarms(ctx, alarmsJson);
        AlarmScheduler.rescheduleAll(ctx);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelAlarm(PluginCall call) {
        AlarmScheduler.cancelById(getContext(), call.getString("id", ""));
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopRinging(PluginCall call) {
        Context ctx = getContext();
        AlarmStorage.setRingingAlarm(ctx, null);
        Intent stop = new Intent(ctx, AlarmForegroundService.class);
        stop.setAction(AlarmForegroundService.ACTION_STOP);
        ctx.startService(stop);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getPending(PluginCall call) {
        Context ctx = getContext();
        JSObject ret = new JSObject();
        ret.put("alarms", AlarmStorage.getAlarmsJson(ctx));
        String ringing = AlarmStorage.getRingingAlarm(ctx);
        if (ringing != null) ret.put("ringingAlarm", ringing);
        call.resolve(ret);
    }

    @PluginMethod
    public void scheduleTestRing(PluginCall call) {
        int delaySeconds = call.getInt("delaySeconds", 10);
        String alarmJson = call.getString("alarm", "{}");
        long triggerAt = System.currentTimeMillis() + Math.max(2, delaySeconds) * 1000L;
        AlarmScheduler.scheduleAtMillis(getContext(), "test_ring", alarmJson, triggerAt, false);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void checkPermissions(PluginCall call) {
        Context ctx = getContext();
        boolean exact = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            exact = am != null && am.canScheduleExactAlarms();
        }
        boolean notif = NotificationManagerCompat.from(ctx).areNotificationsEnabled();
        JSObject ret = new JSObject();
        ret.put("exactAlarm", exact);
        ret.put("fullScreen", true);
        ret.put("notification", notif ? "granted" : "denied");
        call.resolve(ret);
    }
}
`
};

for (const [filename, content] of Object.entries(JAVA_FILES)) {
  fs.writeFileSync(path.join(ALARM_DIR, filename), content, 'utf8');
  console.log(`[setup-native-alarm] wrote ${filename}`);
}

let manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
const PERMISSIONS = [
  'android.permission.SCHEDULE_EXACT_ALARM',
  'android.permission.USE_EXACT_ALARM',
  'android.permission.USE_FULL_SCREEN_INTENT',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.WAKE_LOCK',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.VIBRATE',
  'android.permission.POST_NOTIFICATIONS'
];

for (const perm of PERMISSIONS) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace('<application', `    <uses-permission android:name="${perm}" />\n    <application`);
  }
}

if (!manifest.includes('android:showWhenLocked="true"')) {
  manifest = manifest.replace(
    /(android:name="[^"]*MainActivity")/,
    '$1\n            android:showWhenLocked="true"\n            android:turnScreenOn="true"'
  );
}

const COMPONENTS_XML = `
        <receiver
            android:name="${APP_PKG}.alarm.AlarmReceiver"
            android:exported="false" />

        <receiver
            android:name="${APP_PKG}.alarm.BootReceiver"
            android:enabled="true"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.LOCKED_BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
                <action android:name="android.intent.action.TIME_SET" />
                <action android:name="android.intent.action.TIMEZONE_CHANGED" />
            </intent-filter>
        </receiver>

        <service
            android:name="${APP_PKG}.alarm.AlarmForegroundService"
            android:exported="false"
            android:foregroundServiceType="mediaPlayback" />
`;

if (!manifest.includes('alarm.BootReceiver')) {
  manifest = manifest.replace('</application>', `${COMPONENTS_XML}\n    </application>`);
}

fs.writeFileSync(MANIFEST_PATH, manifest, 'utf8');
console.log('[setup-native-alarm] patched AndroidManifest.xml');

const MAIN_ACTIVITY_CODE = `package ${APP_PKG};

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import ${APP_PKG}.alarm.JonathanAlarmPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(JonathanAlarmPlugin.class);
        super.onCreate(savedInstanceState);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        forwardAlarmIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        forwardAlarmIntent(intent);
    }

    private void forwardAlarmIntent(Intent intent) {
        if (intent != null && intent.hasExtra("alarm_json")) {
            JonathanAlarmPlugin.dispatchTriggered(intent.getStringExtra("alarm_json"));
        }
    }
}
`;

fs.writeFileSync(MAIN_ACTIVITY_PATH, MAIN_ACTIVITY_CODE, 'utf8');
console.log('[setup-native-alarm] updated MainActivity.java');
