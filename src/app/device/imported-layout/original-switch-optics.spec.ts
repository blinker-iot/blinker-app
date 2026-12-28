import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OriginalSwitchOpticsComponent } from './original-switch-optics';

describe('original iOS 26.1 thick switch lens', () => {
  const ns = 'http://www.w3.org/2000/svg';

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [OriginalSwitchOpticsComponent] });
    vi.stubGlobal('CanvasRenderingContext2D', class {});
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mount() {
    const fixture = TestBed.createComponent(OriginalSwitchOpticsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const filter = element.querySelector('#bl-original-switch-refraction')!;
    expect(filter.namespaceURI).toBe(ns);
    expect(filter.id).toBe('bl-original-switch-refraction');
    expect(filter.getAttribute('primitiveUnits')).toBeNull(); // userSpaceOnUse
    expect(filter.getAttribute('color-interpolation-filters')).toBe('sRGB');
    expect(['x', 'y', 'width', 'height'].map(attr => filter.getAttribute(attr)))
      .toEqual(['0%', '0%', '100%', '100%']);
    expect(filter.closest('svg')?.getAttribute('width')).toBe('0');
    return { filter, fixture };
  }

  function fakeCanvas() {
    const buffers: Uint8ClampedArray[] = [];
    const createImageData = vi.fn((width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      buffers.push(data);
      return { data };
    });
    const putImageData = vi.fn();
    const context = { createImageData, putImageData } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValueOnce('data:image/png;base64,AAAA')
      .mockReturnValue('data:image/png;base64,BBBB');
    return { buffers, createImageData, putImageData, encode };
  }

  it('shares the two original 64×42 maps and applies the complete thick glass pipeline', async () => {
    const { buffers, createImageData, putImageData, encode } = fakeCanvas();
    const { filter, fixture } = await mount();
    const images = [...filter.getElementsByTagNameNS(ns, 'feImage')];
    expect(images.map(image => image.id)).toEqual([
      'blinker-thick-refraction-displacement', 'blinker-thick-refraction-specular',
    ]);
    for (const image of images) {
      expect(['width', 'height', 'preserveAspectRatio'].map(attr => image.getAttribute(attr)))
        .toEqual(['64', '42', 'none']);
    }
    expect(images[0].getAttribute('href')).toBe('data:image/png;base64,AAAA');
    expect(images[1].getAttribute('href')).toBe('data:image/png;base64,BBBB');
    expect(Array.from(filter.children, el => el.localName)).toEqual([
      'feGaussianBlur', 'feImage', 'feDisplacementMap', 'feColorMatrix', 'feImage',
      'feComposite', 'feComponentTransfer', 'feBlend', 'feBlend',
    ]);
    const displace = filter.getElementsByTagNameNS(ns, 'feDisplacementMap')[0];
    expect(displace.id).toBe('blinker-thick-refraction-map');
    expect(displace.getAttribute('in')).toBe('blurredSource');
    expect(displace.getAttribute('in2')).toBe('thickLiquidDisplacement');
    expect(displace.getAttribute('xChannelSelector')).toBe('R');
    expect(displace.getAttribute('yChannelSelector')).toBe('G');
    expect(displace.getAttribute('scale')).toBe('27.206');
    expect(filter.getElementsByTagNameNS(ns, 'feGaussianBlur')[0].getAttribute('stdDeviation')).toBe('0');
    expect(filter.getElementsByTagNameNS(ns, 'feFuncA')[0].getAttribute('slope')).toBe('0');
    expect(filter.getElementsByTagNameNS(ns, 'feComposite')[0].getAttribute('in2')).toBe('specularLayer');
    expect(filter.getElementsByTagNameNS(ns, 'feBlend')[1].getAttribute('in2')).toBe('withSpecularSaturation');
    expect(createImageData.mock.calls).toEqual([[64, 42], [64, 42]]);
    const pixel = (map: number, x: number, y: number) => {
      const i = (y * 64 + x) * 4;
      return [...buffers[map].slice(i, i + 4)];
    };
    // The original profile samples the rim at integer coordinates. Do not
    // recenter it or rescale the displacement to objectBoundingBox units.
    expect(pixel(0, 0, 0)).toEqual([128, 128, 0, 255]);
    expect(pixel(0, 32, 21)).toEqual([129, 129, 0, 255]);
    expect(pixel(0, 1, 21)).toEqual([156, 129, 0, 255]);
    expect(pixel(0, 63, 21)).toEqual([101, 129, 0, 255]);
    expect(pixel(0, 32, 1)).toEqual([129, 169, 0, 255]);
    expect(pixel(0, 32, 41)).toEqual([129, 88, 0, 255]);
    expect(pixel(1, 32, 21)).toEqual([0, 0, 0, 0]);
    expect(pixel(1, 1, 21)).toEqual([127, 127, 127, 63]);
    expect(pixel(1, 32, 1)).toEqual([220, 220, 220, 190]);
    fixture.destroy();
    await mount();
    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it.each(['missing-context', 'blocked-export', 'empty-export', 'missing-specular'])(
    'leaves the source visible for %s', async reason => {
      if (reason === 'missing-context') {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
      } else {
        const { encode } = fakeCanvas();
        if (reason === 'blocked-export') encode.mockReset().mockImplementation(() => { throw new Error('canvas blocked'); });
        if (reason === 'empty-export') encode.mockReset().mockReturnValue('data:,');
        if (reason === 'missing-specular') encode.mockReturnValue('data:,');
      }
      const { filter } = await mount();
      expect(filter.getElementsByTagNameNS(ns, 'feImage').length).toBe(0);
      expect(filter.getElementsByTagNameNS(ns, 'feOffset')[0].getAttribute('in')).toBe('SourceGraphic');
    },
  );
});
