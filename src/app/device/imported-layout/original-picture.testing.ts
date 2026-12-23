import { vi } from 'vitest';

// Image probes stay offline until the test supplies a load or error event.
export function observePictures() {
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class {
    constructor() {
      const image = document.createElement('img');
      Object.defineProperty(image, 'src', { value: '', writable: true });
      images.push(image);
      return image;
    }
  });
  return images;
}

export function loaded(image: HTMLImageElement) {
  Object.defineProperties(image, { naturalWidth: { value: 280 }, naturalHeight: { value: 120 } });
  image.dispatchEvent(new Event('load'));
}
