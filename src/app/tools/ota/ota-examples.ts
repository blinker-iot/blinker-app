import { Component, computed, input, signal } from '@angular/core';
import { Clipboard } from '@capacitor/clipboard';
import { networkSketch, wifiBoards, type TestBoard } from './network-sketch';

@Component({
  selector: 'app-ota-examples',
  standalone: true,
  templateUrl: './ota-examples.html',
  styleUrl: './ota-examples.scss',
})
export class OtaExamples {
  readonly transport = input.required<'wifi' | 'ble'>();
  readonly busy = input(false);
  readonly expanded = signal(false);
  readonly boards = computed(() => wifiBoards.filter(b => this.transport() === 'wifi' || b.ble));
  readonly selected = signal<TestBoard>(wifiBoards[0]);
  readonly sketch = computed(() => networkSketch(this.selected()));
  readonly copyMessage = signal('');
  readonly copying = signal(false);

  select(board: TestBoard) {
    if (this.busy() || !this.boards().includes(board)) return;
    this.selected.set(board);
    this.copyMessage.set('');
  }

  async copy() {
    if (this.busy() || this.copying()) return;
    const board = this.selected();
    this.copying.set(true);
    try {
      await Clipboard.write({ string: this.sketch() });
      if (board === this.selected()) this.copyMessage.set(board.chip + ' 示例已复制');
    } catch {
      if (board === this.selected()) this.copyMessage.set('复制未完成，请在代码框内长按或全选后复制。');
    } finally {
      this.copying.set(false);
    }
  }
}
