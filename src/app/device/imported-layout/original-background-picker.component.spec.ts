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
});
