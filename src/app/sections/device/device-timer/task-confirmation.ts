import type { AlertController } from '@ionic/angular/standalone';
import type { TimerService } from './timer.service';

// Each retained Ionic page owns its own TimerService. Share one prompt across
// the page actions and its recovery panel, never across unrelated views.
const active = new WeakMap<TimerService, { shown?: HTMLIonAlertElement }>();

async function dismiss(alert: HTMLIonAlertElement): Promise<void> {
  try {
    if (await alert.dismiss(undefined, 'cancel')) return;
  } catch { /* Only remove this view's own overlay. */ }
  alert.remove?.();
}

export function cancelTaskConfirmation(timer: TimerService): void {
  const prompt = active.get(timer);
  active.delete(timer);
  if (prompt?.shown) void dismiss(prompt.shown);
}

export async function confirmTask(timer: TimerService, alerts: AlertController, current: () => boolean,
  header: string, message: string, failed: () => void, label = '确认'): Promise<{ at?: number } | undefined> {
  const signal = timer.viewSignal;
  if (active.has(timer) || signal?.aborted || !current()) return;
  const prompt: { shown?: HTMLIonAlertElement } = {};
  active.set(timer, prompt);
  const valid = () => active.get(timer) === prompt && current();
  const cancel = () => { if (active.get(timer) === prompt) cancelTaskConfirmation(timer); };
  signal?.addEventListener('abort', cancel, { once: true });
  let alert: HTMLIonAlertElement | undefined, at: number | undefined;
  try {
    alert = await alerts.create({ header, message,
      buttons: [{ text: '取消', role: 'cancel' }, { text: label, role: 'confirm',
        handler: () => { at ??= performance.now(); } }] });
    if (!valid()) { alert.remove(); return; }
    await alert.present();
    if (!valid()) { await dismiss(alert); return; }
    prompt.shown = alert;
    if ((await alert.onDidDismiss()).role === 'confirm' && valid()) return { at };
  } catch {
    alert?.remove?.();
    if (valid()) failed();
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (active.get(timer) === prompt) active.delete(timer);
  }
}
