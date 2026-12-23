package tech.diandeng.iot;

import android.app.NotificationManager;
import org.junit.Test;
import static org.junit.Assert.*;

public class BlinkerMessageAlertsTest {
    @Test public void checksAppAndGroupEvenWhenRuntimePermissionWasGranted() {
        assertTrue(BlinkerMessageAlerts.blocked(false, NotificationManager.IMPORTANCE_DEFAULT, false));
        assertTrue(BlinkerMessageAlerts.blocked(false, null, false));
        assertTrue(BlinkerMessageAlerts.blocked(true, NotificationManager.IMPORTANCE_DEFAULT, true));
    }

    @Test public void missingOrQuietChannelIsNotBlocked() {
        assertFalse(BlinkerMessageAlerts.blocked(true, null, false));
        assertFalse(BlinkerMessageAlerts.blocked(true, NotificationManager.IMPORTANCE_LOW, false));
        assertTrue(BlinkerMessageAlerts.blocked(true, NotificationManager.IMPORTANCE_NONE, false));
    }
}
