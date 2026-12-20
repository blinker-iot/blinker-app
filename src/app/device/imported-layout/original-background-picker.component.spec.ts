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
    c.skin = { headerColor: 'transparent', headerStyle: 'dark', background: { img: 'https://example.com/bg.jpg', isFull: true } };
    expect(c.draft).toEqual(originalSkin()); expect(c.options).toHaveLength(12);
  });
});
