package tech.diandeng.iot;

import android.view.Surface;
import org.junit.Test;
import static org.junit.Assert.*;

public class BlinkerDisplayInfoTest {
    @Test public void keepsNaturalDimensionsAtZeroAndHalfTurns() {
        assertArrayEquals(new int[] {1080, 2400}, BlinkerDisplayInfo.orientedSize(1080, 2400, Surface.ROTATION_0));
        assertArrayEquals(new int[] {1920, 1080}, BlinkerDisplayInfo.orientedSize(1920, 1080, Surface.ROTATION_180));
    }

    @Test public void rotatesPortraitAndLandscapeDisplaysByAQuarterTurn() {
        assertArrayEquals(new int[] {2400, 1080}, BlinkerDisplayInfo.orientedSize(1080, 2400, Surface.ROTATION_90));
        assertArrayEquals(new int[] {1080, 1920}, BlinkerDisplayInfo.orientedSize(1920, 1080, Surface.ROTATION_270));
    }

    @Test public void rejectsInvalidDisplayData() {
        assertNull(BlinkerDisplayInfo.orientedSize(0, 2400, Surface.ROTATION_0));
        assertNull(BlinkerDisplayInfo.orientedSize(1080, -1, Surface.ROTATION_90));
        assertNull(BlinkerDisplayInfo.orientedSize(1080, 2400, -1));
    }
}
