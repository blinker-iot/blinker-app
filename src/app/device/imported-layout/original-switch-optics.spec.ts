import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OriginalSwitchOpticsComponent } from './original-switch-optics';

describe('original switch circular lens', () => {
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
    expect(filter.getAttribute('primitiveUnits')).toBe('objectBoundingBox');
    expect(filter.closest('svg')?.getAttribute('width')).toBe('0');
    return { filter, fixture };
  }

  function fakeCanvas() {
    const buffer = new Uint8ClampedArray(42 * 42 * 4);
    const createImageData = vi.fn(() => ({ data: buffer }));
    const putImageData = vi.fn();
    const context = { createImageData, putImageData } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AAAA');
    return { buffer, createImageData, putImageData, encode };
  }

  it('uses a single local RG map, with opposing centre and edge shifts on both axes', async () => {
    const { buffer, createImageData, putImageData, encode } = fakeCanvas();
    const { filter, fixture } = await mount();
    const image = filter.getElementsByTagNameNS(ns, 'feImage')[0];
    const displace = filter.getElementsByTagNameNS(ns, 'feDisplacementMap')[0];
    expect(image.getAttribute('href')).toBe('data:image/png;base64,AAAA');
    expect(displace.getAttribute('in2')).toBe(image.getAttribute('result'));
    expect(displace.getAttribute('xChannelSelector')).toBe('R');
    expect(displace.getAttribute('yChannelSelector')).toBe('G');
    expect(Number(displace.getAttribute('scale'))).toBeCloseTo(0.582277, 5);
    expect(createImageData).toHaveBeenCalledWith(42, 42);
    const pixel = (x: number, y: number) => {
      const i = (y * 42 + x) * 4;
      return [...buffer.slice(i, i + 4)];
    };
    expect(pixel(0, 0)).toEqual([128, 128, 0, 255]);
    expect(pixel(26, 21)).toEqual([135, 129, 0, 255]);
    expect(pixel(41, 21)).toEqual([65, 126, 0, 255]);
    expect(pixel(0, 21)).toEqual([191, 126, 0, 255]);
    expect(pixel(21, 41)).toEqual([126, 65, 0, 255]);
    fixture.destroy();
    await mount();
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it.each(['missing-context', 'blocked-export', 'empty-export'])('leaves the source visible for %s', async reason => {
    if (reason === 'missing-context') {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    } else {
      const { encode } = fakeCanvas();
      if (reason === 'blocked-export') encode.mockImplementation(() => { throw new Error('canvas blocked'); });
      else encode.mockReturnValue('data:,');
    }
    const { filter } = await mount();
    expect(filter.getElementsByTagNameNS(ns, 'feImage').length).toBe(0);
    expect(filter.getElementsByTagNameNS(ns, 'feOffset')[0].getAttribute('in')).toBe('SourceGraphic');
  });
});
