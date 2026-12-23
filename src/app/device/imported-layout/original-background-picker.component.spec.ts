import { describe, it, expect } from 'vitest';
import { OriginalBackgroundPickerComponent } from './original-background-picker.component';
import { originalSkin } from './imported-document';

describe('OriginalBackgroundPickerComponent', () => {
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
    c.custom('https://example.com/background.jpg'); c.applyCustom(); c.position(true); c.style('dark');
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
    picker.custom('  https://example.com/first.jpg  ');
    picker.confirm();
    expect(confirmed[0]).toMatchObject({
      headerStyle: 'dark', background: { img: 'https://example.com/first.jpg', isFull: true },
    });
    expect(initial).toEqual(originalSkin());
    picker.skin = confirmed[0];
    picker.position(false);
    picker.style('light');
    picker.custom('https://example.com/second.jpg');
    picker.confirm();
    expect(confirmed[1]).toMatchObject({
      headerStyle: 'light', background: { img: 'https://example.com/second.jpg', isFull: false },
    });
    expect(confirmed[0].background.img).toBe('https://example.com/first.jpg');
  });
  it('keeps the dialog open on an invalid replacement and clears pending input on preset selection', () => {
    const picker = new OriginalBackgroundPickerComponent();
    const confirmed: ReturnType<typeof originalSkin>[] = [];
    picker.confirmed.subscribe(value => confirmed.push(value));
    picker.custom('https://example.com/photo.jpg');
    picker.applyCustom();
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
