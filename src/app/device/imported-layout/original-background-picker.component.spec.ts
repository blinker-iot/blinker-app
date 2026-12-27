import { observePictures, loaded } from './original-picture.testing';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { OriginalBackgroundPickerComponent } from './original-background-picker.component';
import { originalSkin } from './imported-document';

describe('OriginalBackgroundPickerComponent', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('does not replace a good picture when a well-formed address returns HTML, times out or has no pixels', () => {
    vi.useFakeTimers();
    const images = observePictures();
    const c = new OriginalBackgroundPickerComponent();
    const confirmed = vi.fn();
    c.confirmed.subscribe(confirmed);
    c.select('assets/img/bg/2.jpg');
    c.custom('https://example.org/broken.webp');
    c.confirm();
    expect(confirmed).not.toHaveBeenCalled();
    expect(c.draft.background.img).toBe('assets/img/bg/2.jpg');
    expect(images[0].referrerPolicy).toBe('no-referrer');
    images[0].dispatchEvent(new Event('error'));
    expect(c.customError).toBeTruthy();
    expect(c.customUrl).toBe('https://example.org/broken.webp');
    c.confirm();
    images[1].dispatchEvent(new Event('load'));
    expect(c.customError).toBeTruthy();
    c.confirm();
    vi.advanceTimersByTime(12_000);
    expect(c.customError).toContain('超时');
    loaded(images[2]);
    expect(confirmed).not.toHaveBeenCalled();
    expect(c.draft.background.img).toBe('assets/img/bg/2.jpg');
    c.confirm();
    loaded(images[3]);
    expect(confirmed).toHaveBeenCalledOnce();
    expect(c.customError).toBe('');
  });

  it('drops a pending confirm on edits, preset selection, cancellation or destruction', () => {
    const images = observePictures();
    const c = new OriginalBackgroundPickerComponent();
    const confirmed = vi.fn();
    c.confirmed.subscribe(confirmed);
    c.custom('https://example.org/one.png');
    c.confirm();
    c.confirm();
    expect(images).toHaveLength(1);
    c.custom('https://example.org/two.png');
    c.confirm();
    loaded(images[0]);
    expect(c.checking()).toBe(true);
    c.select('assets/img/bg/1.jpg');
    loaded(images[1]);
    expect(c.draft.background.img).toBe('assets/img/bg/1.jpg');
    c.custom('https://example.org/three.png');
    c.confirm();
    c.cancel();
    loaded(images[2]);
    c.custom('https://example.org/four.png');
    c.confirm();
    c.ngOnDestroy();
    loaded(images[3]);
    expect(confirmed).not.toHaveBeenCalled();
    expect(c.checking()).toBe(false);
    expect(c.draft.background.img).toBe('assets/img/bg/1.jpg');
  });

  it('requires consent before checking the original image and never prints a signed address on failure', () => {
    const images = observePictures();
    const c = new OriginalBackgroundPickerComponent();
    const preview = vi.fn();
    c.preview.subscribe(preview);
    c.originalPicture = { ...originalSkin(), background: { img: 'https://example.org/bg?sig=fixture', isFull: true } };
    c.previewOriginal();
    expect(images).toHaveLength(0);
    c.confirmingOriginal = true;
    c.previewOriginal();
    images[0].dispatchEvent(new Event('error'));
    expect(c.customError).toBeTruthy();
    expect(c.customError + c.customUrl).not.toContain('fixture');
    expect(preview).not.toHaveBeenCalled();
    c.confirmingOriginal = true;
    c.previewOriginal();
    loaded(images[1]);
    expect(preview).toHaveBeenCalledOnce();
    expect(c.usingOriginal).toBe(true);
    expect(c.customUrl).toBe('');
  });

  it('can confirm the selected preset after a failed original preview without validating an empty URL', () => {
    const images = observePictures();
    const c = new OriginalBackgroundPickerComponent();
    const confirmed = vi.fn();
    c.confirmed.subscribe(confirmed);
    c.select('assets/img/bg/2.jpg');
    c.originalPicture = { ...originalSkin(), background: { img: 'https://example.org/bg?sig=fixture', isFull: true } };
    c.confirmingOriginal = true;
    c.previewOriginal();
    images[0].dispatchEvent(new Event('error'));
    expect(c.customError).toBeTruthy();
    expect(c.customUrl).toBe('');
    c.position(true);
    c.confirm();
    expect(confirmed).toHaveBeenCalledOnce();
    expect(confirmed.mock.calls[0][0].background).toEqual({ img: 'assets/img/bg/2.jpg', isFull: true });
    expect(images).toHaveLength(1);
  });

  it('copies input and emits separate preview/confirmation snapshots', () => {
    const c = new OriginalBackgroundPickerComponent(), input = originalSkin();
    c.skin = input;
    let preview = originalSkin(), confirmed = originalSkin();
    c.preview.subscribe(v => preview = v); c.confirmed.subscribe(v => confirmed = v);
    c.select('assets/img/bg/f2.jpg'); c.confirm();
    expect(input).toEqual(originalSkin());
    expect(preview.background).toEqual({ img: 'assets/img/bg/f2.jpg', isFull: true });
    expect(confirmed).toEqual(preview); expect(confirmed).not.toBe(preview);
    preview.background.img = ''; expect(c.draft.background.img).toBe('assets/img/bg/f2.jpg');
  });
  it('supports switches, no background and cancel without confirmation', () => {
    const c = new OriginalBackgroundPickerComponent(); let confirmations = 0, cancellations = 0;
    c.confirmed.subscribe(() => confirmations++); c.cancelled.subscribe(() => cancellations++);
    c.select('assets/img/bg/1.jpg'); c.position(true); c.style('light');
    expect(c.draft.background.isFull).toBe(true); expect(c.draft.headerStyle).toBe('light');
    c.select(''); expect(c.draft).toEqual(originalSkin()); c.cancel();
    expect(confirmations).toBe(0); expect(cancellations).toBe(1);
  });
  it('rejects external paths and normalizes untrusted initial skin', () => {
    const c = new OriginalBackgroundPickerComponent(); let previews = 0;
    c.preview.subscribe(() => previews++); c.select('https://example.com/bg.jpg');
    expect(previews).toBe(0);
    c.skin = { headerColor: 'transparent', headerStyle: 'dark', background: { img: 'javascript:alert(1)', isFull: true } };
    expect(c.draft).toEqual(originalSkin()); expect(c.options).toHaveLength(12);
  });
  it('previews a custom background without mutating input, and retains the last valid choice on invalid input', () => {
    const c = new OriginalBackgroundPickerComponent(), input = originalSkin();
    c.skin = input;
    const images = observePictures();
    c.custom('https://example.com/background.jpg'); c.applyCustom(); loaded(images[0]); c.position(true); c.style('dark');
    const valid = structuredClone(c.draft);
    expect(input).toEqual(originalSkin());
    expect(valid.background.img).toBe('https://example.com/background.jpg');
    for (const url of ['javascript:alert(1)', 'data:image/png;base64,AA', 'https://user:password@example.com/a']) {
      c.custom(url); c.applyCustom(); expect(c.customError).not.toBe(''); expect(c.draft).toEqual(valid);
    }
    let confirmed: unknown; c.confirmed.subscribe(value => confirmed = value); c.cancel();
    expect(confirmed).toBeUndefined(); c.confirm(); expect(confirmed).toEqual(valid);
  });
  it('does not promote an arbitrary imported background into the offline source skin', () => {
    const selected = { headerColor: 'transparent' as const, headerStyle: 'dark' as const,
      background: { img: 'https://example.com/background.jpg', isFull: true } };
    expect(originalSkin({ dashboard: [], config: selected })).toEqual(originalSkin());
    const c = new OriginalBackgroundPickerComponent(); c.skin = selected;
    expect(c.draft).toEqual(selected);
  });
  it('never offers unsafe or non-HTTPS imports and drops consent when the source changes', () => {
    const picker = new OriginalBackgroundPickerComponent();
    const skin = (img: string) => ({ ...originalSkin(), background: { img, isFull: true } });
    const previews: unknown[] = [];
    picker.preview.subscribe(next => previews.push(next));
    for (const value of ['assets/img/bg/1.jpg', 'http://images.example.org/p.jpg', '//images.example.org/p.jpg',
      'https:images.example.org/p.jpg', 'https://user:pass@images.example.org/bg', 'https://example.org/p#x',
      'https://example.org/one two', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://lamp.local/a',
      'https://example.org/' + 'a'.repeat(2048), 'javascript:alert(1)']) {
      picker.originalPicture = skin(value);
      expect(picker.originalHost).toBe('');
    }
    picker.originalPicture = skin('https://a.example.org/p.jpg?private=1');
    picker.confirmingOriginal = true;
    picker.originalPicture = skin('https://b.example.org/p.jpg');
    expect(picker.confirmingOriginal).toBe(false);
    picker.previewOriginal();
    expect(previews).toEqual([]);
    expect(picker.originalHost).toBe('b.example.org');
    expect(picker.customUrl).toBe('');
  });
  it('uses the typed address on confirm without requiring a preview and preserves explicit positioning on replacement', () => {
    const picker = new OriginalBackgroundPickerComponent();
    const initial = originalSkin();
    picker.skin = initial;
    const confirmed: typeof initial[] = [];
    picker.confirmed.subscribe(value => confirmed.push(value));
    const images = observePictures();
    picker.custom('  https://example.com/first.jpg  ');
    picker.confirm();
    expect(confirmed).toHaveLength(0);
    loaded(images[0]);
    expect(confirmed[0]).toMatchObject({
      headerStyle: 'dark', background: { img: 'https://example.com/first.jpg', isFull: true },
    });
    expect(initial).toEqual(originalSkin());
    picker.skin = confirmed[0];
    picker.position(false);
    picker.style('light');
    picker.custom('https://example.com/second.jpg');
    picker.confirm();
    loaded(images[1]);
    expect(confirmed[1]).toMatchObject({
      headerStyle: 'light', background: { img: 'https://example.com/second.jpg', isFull: false },
    });
    expect(confirmed[0].background.img).toBe('https://example.com/first.jpg');
  });
  it('keeps the dialog open on an invalid replacement and clears pending input on preset selection', () => {
    const picker = new OriginalBackgroundPickerComponent();
    const confirmed: ReturnType<typeof originalSkin>[] = [];
    picker.confirmed.subscribe(value => confirmed.push(value));
    const images = observePictures();
    picker.custom('https://example.com/photo.jpg');
    picker.applyCustom();
    loaded(images[0]);
    for (const bad of ['', 'javascript:alert(1)', 'https://user:pass@example.com/bg']) {
      picker.custom(bad);
      picker.confirm();
      expect(picker.customError).not.toBe('');
      expect(picker.draft.background.img).toBe('https://example.com/photo.jpg');
      expect(confirmed).toHaveLength(0);
    }
    picker.select('assets/img/bg/2.jpg');
    expect(picker.customUrl).toBe('');
    expect(picker.customError).toBe('');
    picker.confirm();
    expect(confirmed[0]).toMatchObject({ headerStyle: 'dark', background: { img: 'assets/img/bg/2.jpg', isFull: false } });
    picker.custom('https://example.com/not-applied.jpg');
    picker.select('');
    picker.confirm();
    expect(confirmed[1]).toEqual(originalSkin());
  });
});
