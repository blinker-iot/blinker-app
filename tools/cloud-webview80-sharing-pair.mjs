// Two isolated Chromium contexts, one ephemeral Rust gateway. The peer refuses to run
// without freshly provisioned local PostgreSQL, Redis and synthetic identities.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startGateway } from './cloud-webview80-gateway.mjs';

const card = '.device-card-item[role="link"][data-id="device_22222222-2222-4222-8222-222222222222"]';

// One foreground tick after acceptance, plus time for the UI and loopback requests.
const recentGrantRefreshMs = 8_000;

async function checkRefresh(result, field, started, wait) {
  try {
    await wait();
  } finally {
    result[field] = Math.ceil(performance.now() - started);
  }
  assert.ok(result[field] <= recentGrantRefreshMs,
    `${result.step} took ${result[field]}ms (limit ${recentGrantRefreshMs}ms)`);
}

export async function startSharePair({ leave = false } = {}) {
  const { initial, send, close } = await startGateway('pair');
  const counts = { accept: 0, revoke: 0, ownerLists: 0, guestLists: 0, guestInvitations: 0,
    ...(leave ? { leave: 0, ownerReadsAfterLeave: 0 } : {}) };
  let grant;
  const root = '/api/v2/';
  const members = 'devices/' + initial.device + '/shares';
  const api = async (request, who, headers) => {
    const url = new URL(request.url());
    const name = url.pathname.slice(root.length);
    if (!url.pathname.startsWith(root) || !(name === members || name.startsWith(members + '/') ||
        /^(shares\/|share-invitations[/:]|messages(?:$|\/))/.test(name))) return false;
    const method = request.method();
    const body = request.postData();
    const exiting = leave && method === 'DELETE';
    if (exiting) {
      assert.ok(who === 'guest' && grant && name === 'shares/received/' + initial.device + '/' + grant &&
        !url.search && !counts.leave, 'Only the current guest grant may be released, exactly once');
    }
    const response = await send({ who, method, path: name + url.search, body: body ? JSON.parse(body) : null });
    if (name === 'share-invitations:accept') {
      counts.accept++;
      grant = response.data.share.shareId;
    }
    if (exiting) {
      assert.equal(response.data.share.state, 'revoked');
      assert.ok(response.data.share.shareId === grant);
      counts.leave++;
    }
    if (counts.leave && who === 'owner' && name === members && method === 'GET') counts.ownerReadsAfterLeave++;
    if (name.startsWith(members + '/') && method === 'DELETE') counts.revoke++;
    if (who === 'owner' && name === members) counts.ownerLists++;
    if (who === 'guest' && name === 'shares/received') counts.guestLists++;
    if (who === 'guest' && name === 'share-invitations/received') counts.guestInvitations++;
    await request.respond({ status: response.status, headers, body: JSON.stringify(response) });
    return true;
  };
  return { api, close, counts, leave, link: 'diandeng://share/' + initial.link, async verify() {
    assert.equal(counts.accept, 1);
    assert.equal(counts.revoke, leave ? 0 : 1);
    if (leave) assert.equal(counts.leave, 1);
    assert.equal((await send({ finish: true })).verified, true);
    assert.equal(await close(), 0);
  }};
}

// The guest leaves through the same confirmation UI a member sees. No owner
// navigation, reload, push event or injected app state may trigger the refresh.
async function leaveWhileOwnerWatches({ owner, guest, pair, result, tap, waitVisible, waitFor, manager, row, received }) {
  result.step = 'guest confirms leaving while the owner stays on the original overview';
  await tap(manager + ' .received-devices .leave-action', guest);
  await waitFor(guest, 'ion-alert .alert-head', '确认退出分享');
  await waitFor(guest, 'ion-alert .alert-head', 'Cloud Lab');
  assert.equal(pair.counts.leave, 0);
  assert.ok(await owner.$eval(row, el => el.innerText.includes('1 位成员')));
  const then = performance.now();
  await tap('ion-alert .alert-button:not(.alert-button-role-cancel)', guest);
  await waitFor(guest, manager + ' .received-devices .empty-state', '暂无接收的设备');
  assert.equal(await guest.evaluate(s => !document.querySelector(s) &&
    location.pathname === '/share-manager' && window.initialManager === document.querySelector('app-share-manager'), received), true);
  assert.equal(pair.counts.leave, 1);
  assert.equal(pair.counts.revoke, 0);
  result.step = 'owner loses the last member without a push';
  const sameOverview = s => location.pathname === '/share-manager' &&
    document.querySelector('app-share-manager:not(.ion-page-hidden)') === window.initialManager &&
    document.querySelector(s + ' .device-copy small')?.innerText.trim() === '未添加成员';
  await checkRefresh(result, 'refreshAfterLeaveMs', then,
    () => owner.waitForFunction(sameOverview, { timeout: 45_000 }, row));
  assert.equal(pair.counts.ownerReadsAfterLeave, 1, 'One automatic owner GET must establish the removal');
  // Four ordinary foreground ticks would check an active member again.
  result.step = 'no further owner poll after the last member left';
  await sleep(21_000);
  assert.equal(await owner.evaluate(sameOverview, row), true);
  assert.equal(pair.counts.ownerReadsAfterLeave, 1, 'Polling must stop on an empty owner list');
  // This journey can outlast the test build's one-minute idle screen.
  // Exercise its normal wake gesture without forwarding it to the page below.
  const guard = '#blinker-lab-screen-guard';
  result.guardWake = [];
  result.step = 'keep the original roster on screen through idle protection';
  if (await owner.$(guard)) {
    await owner.waitForFunction(s => document.querySelector(s)?.offsetHeight > 0,
      { timeout: 75000 }, guard);
  }
  for (const target of [owner, guest]) {
    const side = target === owner ? 'owner' : 'guest';
    result.step = side + ' returns home after leave';
    if (await target.evaluate(s => document.querySelector(s)?.offsetHeight > 0, guard)) {
      await tap(guard, target);
      await target.waitForFunction(s => document.querySelector(s)?.offsetHeight === 0, {}, guard);
      assert.ok(await target.evaluate(() => location.pathname === '/share-manager' &&
        window.initialManager === document.querySelector('app-share-manager')));
      result.guardWake.push(side);
    }
    if (target === owner) {
      assert.ok(await owner.evaluate(sameOverview, row));
      assert.equal(pair.counts.ownerReadsAfterLeave, 1, 'Idle protection must not restart polling');
    }
    await tap(manager + ' ion-back-button', target);
    await waitVisible('ion-button.notice-button', target);
    assert.equal(await target.evaluate(s => !!document.querySelector(s), card), target === owner,
      'Leaving must drop only the recipient card');
    await tap('ion-button.notice-button', target);
  }
  result.step = 'owner inbox contains acceptance and leave messages';
  await owner.waitForFunction(() => {
    const rows = Array.from(document.querySelectorAll('.message-preview'), el => el.innerText.trim());
    return rows.length === 2 && rows.includes('「小明」已退出「Cloud Lab🌱」的共享。') &&
      rows.includes('「小明」已接受你对「Cloud Lab🌱」的共享邀请。');
  });
  result.step = 'guest sees no self-notification after leaving';
  await waitVisible('[data-testid="message-empty"]', guest);
  assert.equal(await guest.$('.message-preview'), null);
  result.pair = { ...pair.counts };
}

export async function runSharingPair({ owner, guest, pair, result, tap, waitVisible, origin, email, code }) {
  const manager = 'app-share-manager:not(.ion-page-hidden)';
  const receive = async target => {
    await tap('#device-add-menu-trigger', target);
    await tap('.device-add-menu button:nth-child(3)', target);
    await waitVisible('ion-alert input', target);
  };
  const waitFor = (target, selector, text, timeout = 15000) =>
    target.waitForFunction((s, value) => document.querySelector(s)?.innerText.includes(value),
      { timeout }, selector, text);

  result.step = 'owner watches pending viewer invitation';
  await receive(owner);
  await tap('ion-alert .alert-button-role-cancel', owner);
  await owner.waitForFunction(() => !document.querySelector('ion-alert'));
  await tap(manager + ' .share-categories button:first-child', owner);
  const row = manager + ' .device-list .device-row';
  await waitFor(owner, row, '1 条邀请待接受');
  await owner.evaluate(() => { window.initialManager = document.querySelector('app-share-manager'); });

  result.step = 'second context signs in and previews a real local invitation';
  await guest.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await waitVisible('form .login-btn', guest);
  if (await guest.$('input[name=phone]')) await tap('button.email-login-link', guest);
  await waitVisible('input[name=email]', guest);
  await guest.type('input[name=email]', email);
  await guest.type('input[name=code]', code);
  await tap('form .login-btn', guest);
  await receive(guest);
  await guest.$eval('ion-alert input', (el, link) => {
    el.value = link;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: link }));
  }, pair.link);
  await waitFor(guest, '.invitation-page #device-title', 'Cloud Lab');
  await guest.waitForFunction(() => !document.querySelector('ion-alert'));
  assert.equal(pair.counts.accept, 0);
  assert.ok(await owner.$eval(row, el => el.innerText.includes('待接受')));
  result.step = 'accept in second context while owner stays on sharing overview';
  const then = Date.now();
  const reads = pair.counts.ownerLists;
  await tap('.invitation-page .invitation-actions ion-button', guest);
  await waitFor(owner, row, '1 位成员');
  result.refreshOwnerMs = Date.now() - then;
  await owner.waitForFunction(() => document.body.innerText.includes('有人已接受'), { timeout: 4000 });
  assert.ok(pair.counts.ownerLists > reads);
  assert.equal(await owner.evaluate(() => location.pathname === '/share-manager' &&
    window.initialManager === document.querySelector('app-share-manager')), true);
  await waitVisible('app-device:not(.ion-page-hidden) ion-back-button', guest);
  await tap('app-device:not(.ion-page-hidden) ion-back-button', guest);
  result.step = 'recipient watches received list';
  await guest.waitForFunction(() => !location.pathname.startsWith('/device/'));
  result.returnFromDevice = await guest.evaluate(() => location.pathname === '/share-manager');
  assert.equal(result.returnFromDevice, true, 'Back must skip the consumed invitation');
  const received = manager + ' .received-devices .device-row';
  await waitFor(guest, received, 'Cloud Lab');
  await guest.evaluate(() => { window.initialManager = document.querySelector('app-share-manager'); });
  if (pair.leave) {
    return leaveWhileOwnerWatches({ owner, guest, pair, result, tap, waitVisible, waitFor, manager, row, received });
  }
  const receivedBefore = pair.counts.guestLists;

  result.step = 'owner revokes membership while recipient stays on received tab';
  await tap(row, owner);
  await waitVisible('device-share .member-copy', owner);
  const invitationsBefore = pair.counts.guestInvitations;
  const revoked = performance.now();
  await tap('device-share [aria-label="移除成员"]', owner);
  await checkRefresh(result, 'refreshGuestMs', revoked, () => guest.waitForFunction(s => !document.querySelector(s) &&
    !!document.querySelector('.received-devices') &&
    location.pathname === '/share-manager' &&
    window.initialManager === document.querySelector('app-share-manager'), { timeout: 15000 }, received));
  assert.ok(pair.counts.guestLists >= receivedBefore + 2, 'Confirm removal against the directory twice');
  assert.equal(pair.counts.guestInvitations, invitationsBefore, 'Do not reload the invitation inbox on idle ticks');
  assert.equal(pair.counts.revoke, 1);
  await tap('device-share ion-back-button', owner);
  result.step = 'both inboxes show actor, event and device name from the gateway';
  for (const [target, text] of [[owner, '「小明」已接受你对「Cloud Lab🌱」的共享邀请。'],
    [guest, '设备所有者「小李」已撤销「Cloud Lab🌱」的共享。']]) {
    await tap(manager + ' ion-back-button', target);
    await waitVisible('ion-button.notice-button', target);
    assert.equal(await target.evaluate(s => !!document.querySelector(s), card), target === owner,
      'Removing access must drop only the recipient card');
    await tap('ion-button.notice-button', target);
    await waitFor(target, '.message-preview', text);
  }
  result.pair = { ...pair.counts };
}
