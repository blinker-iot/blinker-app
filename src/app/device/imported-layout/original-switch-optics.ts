import { DOCUMENT } from '@angular/common';
import { afterNextRender, ChangeDetectionStrategy, Component, inject, InjectionToken, Injector, signal } from '@angular/core';

// Circular version of the legacy ios261-glass-tuning profile (adapted from
// archisvaze/liquid-glass). Only the map is 42px. CSS owns the actual lens.
const RADIUS = 21;
const SIZE = RADIUS * 2;
const BEZEL = 13;
const THICKNESS = 3;
const ETA = 1 / 3;
const CENTER_SHIFT = 1 / 0.8 - 1;

function refractionProfile(): Float64Array {
  const profile = new Float64Array(128);
  const heightAt = (x: number) => (1 - (1 - x) ** 4) ** 0.25;
  for (let i = 0; i < profile.length; ++i) {
    const x = i / profile.length;
    const height = heightAt(x);
    const slope = (heightAt(x + 0.0001) - height) / 0.0001;
    const ny = -1 / Math.hypot(slope, 1);
    const nx = slope * ny;
    const bend = ETA * ny + Math.sqrt(1 - ETA ** 2 * (1 - ny ** 2));
    profile[i] = -bend * nx * (height * BEZEL + THICKNESS) / (ETA - bend * ny);
  }
  return profile;
}

interface LensMap { url: string; scale: number }

function createLensMap(doc: Document): LensMap | null {
  if (!doc.defaultView?.CanvasRenderingContext2D) return null;
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const profile = refractionProfile();
    const max = Math.max(...profile) + RADIUS * CENTER_SHIFT;
    const image = ctx.createImageData(SIZE, SIZE);
    const data = image.data;
    for (let i = 0; i < SIZE * SIZE; ++i) {
      // Both axes use pixel centres so the circular rim mirrors exactly.
      const x = i % SIZE + 0.5 - RADIUS;
      const y = Math.floor(i / SIZE) + 0.5 - RADIUS;
      const distance = Math.hypot(x, y);
      const inset = RADIUS - distance;
      let shift = inset >= 0 ? CENTER_SHIFT : 0;
      if (inset > -1 && inset <= BEZEL) {
        const index = Math.min(profile.length - 1, Math.floor(Math.max(0, inset) / BEZEL * profile.length));
        shift -= profile[index] * Math.min(1, inset + 1) / distance;
      }
      data[4 * i] = Math.round(128 + x * shift * 127 / max);
      data[4 * i + 1] = Math.round(128 + y * shift * 127 / max);
      data[4 * i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    const url = canvas.toDataURL('image/png');
    // primitiveUnits="objectBoundingBox" scales displacements with the lens.
    return url.startsWith('data:image/png;base64,') ? { url, scale: max / SIZE } : null;
  } catch {
    // Some WebViews allow the context but disallow exporting canvas pixels.
    return null;
  }
}

// One map per app, built after first paint preparation, never per switch.
const LENS_MAP = new InjectionToken<LensMap | null>('Original switch lens', {
  providedIn: 'root',
  factory: () => createLensMap(inject(DOCUMENT)),
});

@Component({
  selector: 'bl-original-switch-optics',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { position: absolute; width: 0; height: 0; pointer-events: none; }'],
  template: `
    <svg width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <filter id="bl-original-switch-refraction" primitiveUnits="objectBoundingBox"
                color-interpolation-filters="sRGB" x="0" y="0" width="1" height="1">
          @if (map(); as lens) {
            <feImage x="0" y="0" width="1" height="1" preserveAspectRatio="none"
                     [attr.href]="lens.url" result="lensMap" />
            <feDisplacementMap in="SourceGraphic" in2="lensMap" xChannelSelector="R"
                               yChannelSelector="G" [attr.scale]="lens.scale" />
          } @else {
            <feOffset in="SourceGraphic" dx="0" dy="0" />
          }
        </filter>
      </defs>
    </svg>
  `,
})
export class OriginalSwitchOpticsComponent {
  protected readonly map = signal<LensMap | null>(null);

  constructor() {
    const injector = inject(Injector);
    afterNextRender(() => this.map.set(injector.get(LENS_MAP)));
  }
}
