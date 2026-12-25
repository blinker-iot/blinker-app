import { DOCUMENT } from '@angular/common';
import { afterNextRender, ChangeDetectionStrategy, Component, inject, InjectionToken, Injector, signal } from '@angular/core';

// 5263c120, ios261-glass-tuning.service. The two canvas generators and the
// optical profile (adapted from archisvaze/liquid-glass) retain their original
// pixel coordinates and default parameters. No tuning UI or saved preferences.
interface LensMap { displacement: string; specular: string; scale: number }

class ThickLens {
  constructor(private readonly document: Document) {}

  createLensMap(): LensMap | null {
    if (!this.document.defaultView?.CanvasRenderingContext2D) return null;
    try {
      const width = 64, height = 42, radius = 21;
      const bezel = 13, thickness = 3, ior = 3;
      const centerRange = 1, centerScaleDisplacement = (1 / 0.8) - 1;
      const profile = this.calculateRefractionProfile(thickness, bezel, ior, 128);
      const edgeMax = Math.max(...Array.from(profile).map(Math.abs)) || 1;
      const centerMax = Math.max(width, height) / 2 * centerRange * Math.abs(centerScaleDisplacement);
      const maxDisplacement = Math.max(edgeMax + centerMax, 1);
      const displacement = this.generateDisplacementMap(
        width, height, radius, bezel, profile, maxDisplacement, centerRange, centerScaleDisplacement,
      );
      if (!displacement.startsWith('data:image/png;base64,')) return null;
      const specular = this.generateSpecularMap(width, height, radius, bezel * 2.5);
      if (!specular.startsWith('data:image/png;base64,')) return null;
      // The old filter rounds its user-space scale after encoding the RG data.
      return { displacement, specular, scale: Math.round(maxDisplacement * 1000) / 1000 };
    } catch {
      // Some WebViews allow a context but disallow exporting canvas pixels.
      return null;
    }
  }

  private calculateRefractionProfile(
    glassThickness: number,
    bezelWidth: number,
    ior: number,
    samples: number
  ): Float64Array {
    const eta = 1 / Math.max(1, ior);
    const heightAt = (x: number) => Math.pow(1 - Math.pow(1 - x, 4), 0.25);
    const profile = new Float64Array(samples);

    for (let index = 0; index < samples; index += 1) {
      const x = index / samples;
      const y = heightAt(x);
      const dx = x < 1 ? 0.0001 : -0.0001;
      const derivative = (heightAt(x + dx) - y) / dx;
      const magnitude = Math.sqrt((derivative * derivative) + 1);
      const normalX = -derivative / magnitude;
      const normalY = -1 / magnitude;
      const dot = normalY;
      const k = 1 - (eta * eta * (1 - (dot * dot)));
      if (k < 0) continue;
      const root = Math.sqrt(k);
      const refractedX = -(eta * dot + root) * normalX;
      const refractedY = eta - ((eta * dot + root) * normalY);
      if (Math.abs(refractedY) < 0.000001) continue;
      profile[index] = refractedX * (((y * bezelWidth) + glassThickness) / refractedY);
    }

    return profile;
  }

  private generateDisplacementMap(
    width: number,
    height: number,
    radius: number,
    bezelWidth: number,
    profile: Float64Array,
    maxDisplacement: number,
    centerRange: number,
    centerScaleDisplacement: number
  ): string {
    const canvas = this.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return '';
    const image = context.createImageData(width, height);
    const pixels = image.data;
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = 128;
      pixels[index + 1] = 128;
      pixels[index + 2] = 0;
      pixels[index + 3] = 255;
    }

    const radiusSquared = radius * radius;
    const outerRadiusSquared = (radius + 1) ** 2;
    const innerRadiusSquared = Math.max(radius - bezelWidth, 0) ** 2;
    const horizontalBody = width - (radius * 2);
    const verticalBody = height - (radius * 2);
    const sampleCount = profile.length;
    const centerX = (width - 1) / 2;
    const centerY = (height - 1) / 2;
    const centerRegionHalfWidth = Math.max(0, (width / 2) * centerRange);
    const centerRegionHalfHeight = Math.max(0, (height / 2) * centerRange);
    const centerRegionRadius = Math.max(0, Math.min(
      radius * centerRange,
      centerRegionHalfWidth,
      centerRegionHalfHeight
    ));

    for (let pixelY = 0; pixelY < height; pixelY += 1) {
      for (let pixelX = 0; pixelX < width; pixelX += 1) {
        const x = pixelX < radius
          ? pixelX - radius
          : pixelX >= width - radius ? pixelX - radius - horizontalBody : 0;
        const y = pixelY < radius
          ? pixelY - radius
          : pixelY >= height - radius ? pixelY - radius - verticalBody : 0;
        const distanceSquared = (x * x) + (y * y);
        if (distanceSquared > outerRadiusSquared) continue;
        const offset = ((pixelY * width) + pixelX) * 4;

        // The zoom mask is sized from the full glass footprint. The bezel adds
        // its Snell displacement on top instead of shrinking the zoom range.
        const centerRegionX = Math.max(
          Math.abs(pixelX - centerX) - Math.max(0, centerRegionHalfWidth - centerRegionRadius),
          0
        );
        const centerRegionY = Math.max(
          Math.abs(pixelY - centerY) - Math.max(0, centerRegionHalfHeight - centerRegionRadius),
          0
        );
        const insideCenterRegion = centerRange > 0
          && ((centerRegionX * centerRegionX) + (centerRegionY * centerRegionY)) <= (centerRegionRadius * centerRegionRadius);
        const centerDisplacementX = insideCenterRegion
          ? (pixelX - centerX) * centerScaleDisplacement
          : 0;
        const centerDisplacementY = insideCenterRegion
          ? (pixelY - centerY) * centerScaleDisplacement
          : 0;
        if (distanceSquared < innerRadiusSquared) {
          pixels[offset] = Math.round(128 + ((centerDisplacementX / maxDisplacement) * 127));
          pixels[offset + 1] = Math.round(128 + ((centerDisplacementY / maxDisplacement) * 127));
          continue;
        }
        const distance = Math.sqrt(distanceSquared);
        if (distance === 0) continue;
        const fromSide = radius - distance;
        const opacity = distanceSquared < radiusSquared
          ? 1
          : 1 - ((distance - radius) / ((radius + 1) - radius));
        if (opacity <= 0) continue;
        const sampleIndex = Math.min(Math.max(0, Math.floor((fromSide / bezelWidth) * sampleCount)), sampleCount - 1);
        const displacement = profile[sampleIndex] || 0;
        const edgeDisplacementX = -(x / distance) * displacement * opacity;
        const edgeDisplacementY = -(y / distance) * displacement * opacity;
        pixels[offset] = Math.round(128 + (((centerDisplacementX + edgeDisplacementX) / maxDisplacement) * 127));
        pixels[offset + 1] = Math.round(128 + (((centerDisplacementY + edgeDisplacementY) / maxDisplacement) * 127));
      }
    }

    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  }

  private generateSpecularMap(
    width: number,
    height: number,
    radius: number,
    bezelWidth: number
  ): string {
    const canvas = this.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return '';
    const image = context.createImageData(width, height);
    const pixels = image.data;
    const radiusSquared = radius * radius;
    const outerRadiusSquared = (radius + 1) ** 2;
    const innerRadiusSquared = Math.max(radius - bezelWidth, 0) ** 2;
    const horizontalBody = width - (radius * 2);
    const verticalBody = height - (radius * 2);
    const specularVector = [Math.cos(Math.PI / 3), Math.sin(Math.PI / 3)];

    for (let pixelY = 0; pixelY < height; pixelY += 1) {
      for (let pixelX = 0; pixelX < width; pixelX += 1) {
        const x = pixelX < radius
          ? pixelX - radius
          : pixelX >= width - radius ? pixelX - radius - horizontalBody : 0;
        const y = pixelY < radius
          ? pixelY - radius
          : pixelY >= height - radius ? pixelY - radius - verticalBody : 0;
        const distanceSquared = (x * x) + (y * y);
        if (distanceSquared > outerRadiusSquared || distanceSquared < innerRadiusSquared) continue;
        const distance = Math.sqrt(distanceSquared);
        if (distance === 0) continue;
        const fromSide = radius - distance;
        const opacity = distanceSquared < radiusSquared
          ? 1
          : 1 - ((distance - radius) / ((radius + 1) - radius));
        if (opacity <= 0) continue;
        const normalX = x / distance;
        const normalY = -y / distance;
        const dot = Math.abs((normalX * specularVector[0]) + (normalY * specularVector[1]));
        const edge = Math.sqrt(Math.max(0, 1 - ((1 - fromSide) ** 2)));
        const coefficient = dot * edge;
        const color = Math.floor(255 * coefficient);
        const offset = ((pixelY * width) + pixelX) * 4;
        pixels[offset] = color;
        pixels[offset + 1] = color;
        pixels[offset + 2] = color;
        pixels[offset + 3] = Math.floor(color * coefficient * opacity);
      }
    }

    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  }
}

// One pair of shared textures per app, never per switch.
const LENS_MAP = new InjectionToken<LensMap | null>('Original switch lens', {
  providedIn: 'root',
  factory: () => new ThickLens(inject(DOCUMENT)).createLensMap(),
});

@Component({
  selector: 'bl-original-switch-optics',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { position: absolute; width: 0; height: 0; pointer-events: none; }'],
  template: `
    <svg width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <filter id="bl-original-switch-refraction"
          color-interpolation-filters="sRGB"
          x="0%" y="0%" width="100%" height="100%">
          @if (map(); as lens) {
            <feGaussianBlur id="blinker-thick-refraction-blur"
              in="SourceGraphic" stdDeviation="0" result="blurredSource"></feGaussianBlur>
            <feImage id="blinker-thick-refraction-displacement"
              result="thickLiquidDisplacement"
              x="0" y="0" width="64" height="42"
              preserveAspectRatio="none" [attr.href]="lens.displacement"></feImage>
            <feDisplacementMap id="blinker-thick-refraction-map"
              in="blurredSource" in2="thickLiquidDisplacement"
              [attr.scale]="lens.scale"
              xChannelSelector="R"
              yChannelSelector="G"
              result="displaced"></feDisplacementMap>
            <feColorMatrix in="displaced" type="saturate" values="1" result="displacedSaturated"></feColorMatrix>
            <feImage id="blinker-thick-refraction-specular"
              result="specularLayer"
              x="0" y="0" width="64" height="42"
              preserveAspectRatio="none" [attr.href]="lens.specular"></feImage>
            <feComposite in="displacedSaturated" in2="specularLayer" operator="in" result="specularMasked"></feComposite>
            <feComponentTransfer in="specularLayer" result="specularFaded">
              <feFuncA id="blinker-thick-refraction-specular-alpha" type="linear" slope="0"></feFuncA>
            </feComponentTransfer>
            <feBlend in="specularMasked" in2="displaced" mode="normal" result="withSpecularSaturation"></feBlend>
            <feBlend in="specularFaded" in2="withSpecularSaturation" mode="normal"></feBlend>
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
