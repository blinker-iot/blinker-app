package tech.diandeng.iot;

import org.junit.Test;
import java.util.Collections;
import static org.junit.Assert.*;

public class BlinkerStatusBarTest {
    @Test public void coldStartUsesOnlyTheSavedAppChoiceAndDefaultsToLight() {
        assertFalse(BlinkerStatusBar.startupDark(Collections.emptyMap()));
        assertFalse(BlinkerStatusBar.startupDark(Collections.singletonMap("dark", false)));
        assertTrue(BlinkerStatusBar.startupDark(Collections.singletonMap("dark", true)));
        assertFalse(BlinkerStatusBar.startupDark(Collections.singletonMap("dark", "invalid")));
    }

    @Test public void matchesBothAppBackdrops() {
        assertEquals(0xfff7f9fc, BlinkerStatusBar.background(false));
        assertEquals(0xff071b2e, BlinkerStatusBar.background(true));
    }

    @Test public void limitsNativeProtectionToTheVisibleStatusArea() {
        assertEquals(0, BlinkerStatusBar.visibleHeight(0, 2400));
        assertEquals(0, BlinkerStatusBar.visibleHeight(84, 0));
        assertEquals(0, BlinkerStatusBar.visibleHeight(-1, 2400));
        assertEquals(84, BlinkerStatusBar.visibleHeight(84, 2400));
        assertEquals(30, BlinkerStatusBar.visibleHeight(84, 30));
    }
}
