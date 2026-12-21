import { TestBed } from '@angular/core/testing';
import { DataService } from '../../core/services/data.service';
import { ImportedLayoutComponent } from './imported-layout';
import { originalDraftKey } from './original-draft';
import { OriginalLayoutPasteComponent } from './original-layout-paste.component';
import { parseOriginalLayoutPaste } from './original-layout-paste';

const pasted = { dashboard: [
  { type: 'btn', key: 'new-button', t0: '<img src=x onerror=alert(1)>', x: 0, y: 0, cols: 2, rows: 2, lstyle: 0, mode: 0 },
] };

describe('original layout paste preview and confirmation', () => {
  afterEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  async function mount() {
    await TestBed.configureTestingModule({ imports: [OriginalLayoutPasteComponent] }).compileComponents();
    const fixture = TestBed.createComponent(OriginalLayoutPasteComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const confirmed = vi.fn();
    fixture.componentInstance.confirmed.subscribe(confirmed);
    const input = (text: string) => {
      const area = root.querySelector<HTMLTextAreaElement>('.paste-source')!;
      area.value = text; area.dispatchEvent(new Event('input', { bubbles: true })); fixture.detectChanges();
    };
    const click = (selector: string) => { root.querySelector<HTMLButtonElement>(selector)!.click(); fixture.detectChanges(); };
    return { fixture, root, confirmed, input, click };
  }

  it('parses and previews escaped data without saving, then confirms at most once and retains JSON', async () => {
    const t = await mount();
    t.input(JSON.stringify(pasted)); t.click('.parse-paste');
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(t.root.querySelector('img')).toBeNull();
    expect(t.root.querySelector('ul')!.textContent).toContain(pasted.dashboard[0].t0);
    const json = t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!;
    expect(json.readOnly).toBe(true); expect(JSON.parse(json.value)).toEqual(pasted);
    t.click('.confirm-paste');
    expect(t.confirmed).toHaveBeenCalledOnce();
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!.value).toBe(json.value);
    expect(localStorage.length).toBe(0);
  });

  it('keeps the decoded JSON when cancelling, without emitting a replacement', async () => {
    const t = await mount(); t.input(JSON.stringify(pasted)); t.click('.parse-paste'); t.click('.cancel-paste');
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!.value).toContain('new-button');
  });

  it('retires a previous preview on new input and rejects corruption without replacing it', async () => {
    const t = await mount(); t.input(JSON.stringify(pasted)); t.click('.parse-paste');
    t.input('{broken');
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    t.click('.parse-paste');
    expect(t.root.querySelector('[role="alert"]')!.textContent).toContain('未更改');
    expect(t.root.textContent).toContain('上次解析结果');
    expect(t.confirmed).not.toHaveBeenCalled();
  });
});

describe('paste into the real original layout draft', () => {
  afterEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  function fixture() {
    const data = { auth: { uuid: 'paste-owner', accessToken: 'controlled' }, sessionEpoch: 2 };
    TestBed.configureTestingModule({ providers: [{ provide: DataService, useValue: data }] });
    const record = { sourceCollection: 'devices' as const, sourceId: 'b'.repeat(24), snapshot: {
      displayName: 'original', layout: { format: 'layouter', data: { config: {}, dashboard: [
        { type: 'tex', key: 'old', t0: '原资料', x: 0, y: 0, cols: 2, rows: 1, lstyle: 0 },
      ] } },
    } };
    const create = () => {
      const page = TestBed.runInInjectionContext(() => new ImportedLayoutComponent());
      page.record = record; page.ngOnChanges({ record: {} as never }); return page;
    };
    return { data, record, create, page: create(), key: originalDraftKey(record, data.auth)! };
  }

  it('does not save during confirmation, restores cancelled edits, and saves only on the existing Save action', () => {
    const f = fixture(), original = JSON.stringify(f.record);
    const preview = parseOriginalLayoutPaste(JSON.stringify(pasted));
    f.page.edit(); f.page.applyPastedLayout(preview);
    expect(f.page.cells[0].widget.key).toBe('new-button');
    expect(localStorage.getItem(f.key)).toBeNull(); expect(JSON.stringify(f.record)).toBe(original);
    f.page.cancel(); expect(f.page.cells[0].widget.key).toBe('old');
    expect(localStorage.getItem(f.key)).toBeNull();
    f.page.edit(); f.page.applyPastedLayout(preview); f.page.save();
    expect(f.create().cells[0].widget).toMatchObject({ key: 'new-button', t0: pasted.dashboard[0].t0 });
    expect(JSON.stringify(f.record)).toBe(original);
  });

  it('preserves the previous saved draft when a replacement is cancelled or storage rejects it', () => {
    const f = fixture(); f.page.edit(); f.page.cells[0].widget['t0'] = '已保存的修改'; f.page.save();
    const stored = localStorage.getItem(f.key);
    f.page.edit(); f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted))); f.page.cancel();
    expect(localStorage.getItem(f.key)).toBe(stored);
    f.page.edit(); f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted)));
    // test-setup installs MemoryStorage rather than the DOM Storage instance.
    // Intercept the actual persistence port and prove this save reached it.
    const save = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('quota'); });
    try {
      f.page.save();
      expect(save).toHaveBeenCalledExactlyOnceWith(f.key, expect.any(String));
    } finally { save.mockRestore(); }
    expect(f.page.editing).toBe(true); expect(localStorage.getItem(f.key)).toBe(stored);
    expect(f.page.status).toContain('未能保存到本机');
    expect(f.create().cells[0].widget['t0']).toBe('已保存的修改');
  });

  it.each(['account', 'readonly', 'preview', 'disabled', 'closed'])('rejects stale confirmation after %s', reason => {
    const f = fixture(); f.page.edit(); const before = f.page.cells;
    if (reason === 'account') f.data.sessionEpoch++;
    if (reason === 'readonly') f.page.editable = false;
    if (reason === 'preview') Object.assign(f.record, { previewOnly: true });
    if (reason === 'disabled') Object.assign(f.record.snapshot, { disabled: true });
    if (reason === 'closed') f.page.cancel();
    const current = reason === 'closed' ? f.page.cells : before;
    f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted)));
    expect(f.page.cells).toBe(current); expect(localStorage.getItem(f.key)).toBeNull();
  });
});
