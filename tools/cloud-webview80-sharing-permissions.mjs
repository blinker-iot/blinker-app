// One synthetic pending link, no mutations. Change the directory reply only
// after the previous state is visible, letting the app's normal poll drive UI.
import assert from 'node:assert/strict';

export function createPermissionsFixture({ id, api }) {
  const invitationId = 'A'.repeat(22);
  const invitationCode = 'A'.repeat(43);
  const initial = { invitationId, state: 'pending', targeted: false, role: 'viewer', canEditConsole: false,
    commandEndpointKeys: null, expiresAt: Date.now() + 600000 };
  const counts = { detail: 0, initial: 0, restricted: 0, restored: 0 };
  let phase = 'initial';
  let expiresAt;

  function read(path) {
    if (path === api + '/share-invitations/' + invitationId) {
      if (phase !== 'initial' || ++counts.detail !== 1) return;
      return { ...initial, invitationCode };
    }
    if (path !== api + '/shares') return;
    counts[phase]++;
    const restricted = phase === 'restricted';
    let item = initial;
    if (restricted) item = { ...initial, role: 'operator', canEditConsole: true };
    if (phase === 'restored') {
      // The server continues to send "pending". It never expires the row for the UI.
      expiresAt ??= Date.now() + 3500;
      item = { ...initial, expiresAt };
    }
    return { logicalDeviceId: id, canGrantConsoleEdit: !restricted, invitations: [item], shares: [] };
  }

  async function exercise({ page, tap, waitVisible, result }) {
    result.step = 'open the owner link sheet for one pending viewer';
    await tap('#device-add-menu-trigger');
    await tap('.device-add-menu button:nth-child(3)');
    await tap('ion-alert .alert-button-role-cancel');
    await page.waitForFunction(() => !document.querySelector('ion-alert'));
    const manager = 'app-share-manager:not(.ion-page-hidden)';
    await tap(manager + ' .share-categories button:first-child');
    const row = manager + ' .device-list .device-row';
    await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('1 条邀请待接受'), {}, row);
    await tap(row);
    const entry = 'device-share:not(.ion-page-hidden) .invitation-entry';
    await waitVisible(entry);
    await tap(entry);
    const selector = '.share-options[aria-labelledby="invitation-link-title"]';
    await waitVisible(selector + ' .options-save');
    const sheet = await page.$(selector);
    assert.ok(sheet);
    const waitState = state => page.waitForFunction((held, rowSelector, stage, expectedLink) => {
      if (!held.isConnected || !held.offsetHeight || !held.offsetWidth) return false;
      const switches = held.querySelectorAll('input[role=switch]');
      const copy = held.querySelector('.options-save');
      const link = held.querySelector('.invitation-link');
      const notice = held.querySelector('[role=status]')?.textContent || '';
      const entries = document.querySelectorAll(rowSelector);
      if (document.body.innerText.includes('有人已接受')) return false;
      if (stage === 'expired') {
        return notice.includes('此邀请已到期') && !switches.length && !copy && !link && !entries.length;
      }
      if (switches.length !== 2 || switches[0].disabled || entries.length !== 1) return false;
      const label = entries[0].querySelector('.member-copy small')?.textContent || '';
      if (stage === 'restricted') {
        return label.includes('可控制') && label.includes('可编辑') && switches[0].checked && switches[1].checked
          && switches[1].disabled && notice.includes('当前服务无法接收') && !copy && !link;
      }
      return label.includes('仅查看') && !label.includes('可编辑') && !switches[0].checked && !switches[1].checked
        && !switches[1].disabled && copy?.offsetHeight > 0 && !copy.disabled && link?.textContent.trim() === expectedLink;
    }, { timeout: 15000 }, sheet, entry, state, 'diandeng://share/' + invitationCode);
    try {
      await waitState('initial');
      assert.ok(counts.initial > 0);
      result.step = 'the same open sheet must disable copying on a restricted owner poll';
      phase = 'restricted';
      await waitState(phase);
      assert.ok(counts.restricted > 0);
      result.step = 'restore viewer access and the original link without reopening';
      phase = 'restored';
      await waitState(phase);
      assert.ok(counts.restored > 0 && Date.now() < expiresAt);
      result.step = 'retire both row and copy controls at the shortened local deadline';
      await waitState('expired');
      assert.ok(Date.now() >= expiresAt);
      assert.equal(counts.detail, 1);
      assert.equal(counts.restored, 1, 'The local timer must hide this pending row before another poll');
      result.sharePermissions = { ...counts, sameSheet: true, expired: true };
    } finally {
      await sheet.dispose();
    }
  }
  return { read, exercise };
}
