package tech.diandeng.iot;

import android.app.NotificationChannel;
import android.app.NotificationChannelGroup;
import android.app.NotificationManager;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Inspect the channel used by Blinker inbox notifications without requesting permissions. */
@CapacitorPlugin(name = "BlinkerMessageAlerts")
public class BlinkerMessageAlerts extends Plugin {
    // The gateway omits priority. capacitor-ntfy maps priority 3 to the default
    // message channel, separate from the foreground service and other priorities.
    static final String CHANNEL = "blinker_ntfy_messages_default";

    static boolean blocked(boolean appEnabled, Integer importance, boolean groupBlocked) {
        return !appEnabled || groupBlocked ||
                (importance != null && importance == NotificationManager.IMPORTANCE_NONE);
    }

    @PluginMethod
    public void status(PluginCall call) {
        try {
            NotificationManager manager = getContext().getSystemService(NotificationManager.class);
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            boolean groupBlocked = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && channel != null && channel.getGroup() != null) {
                NotificationChannelGroup group = manager.getNotificationChannelGroup(channel.getGroup());
                groupBlocked = group != null && group.isBlocked();
            }
            JSObject response = new JSObject();
            response.put("blocked", blocked(manager.areNotificationsEnabled(),
                    channel == null ? null : channel.getImportance(), groupBlocked));
            call.resolve(response);
        } catch (RuntimeException unavailable) {
            call.reject("NOTIFICATION_SETTINGS_UNAVAILABLE");
        }
    }
}
