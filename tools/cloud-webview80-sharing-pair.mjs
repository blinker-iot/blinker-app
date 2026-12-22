// Two isolated Chromium contexts, one ephemeral Rust gateway. The peer refuses to run
// without freshly provisioned local PostgreSQL, Redis and synthetic identities.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

const test = 'enrollment::cloud::tests::share_inbox::browser_pair::two_browser_share';
export async function startSharePair() {
  const exe = process.env.BLINKER_WEBVIEW_PAIR_EXE;
  assert.ok(path.isAbsolute(exe) && /^gateway-[a-f0-9]{16}(?:\.exe)?$/.test(path.basename(exe)));
  const peer = spawn(exe, ['--exact', test, '--ignored', '--nocapture', '--test-threads=1'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BLINKER_TEST_SHARE_PAIR: 'webview80' },
  });
  peer.stderr.resume();
  const exit = new Promise((resolve, reject) => {
    peer.once('error', reject);
    peer.once('close', resolve);
  });
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error('Gateway fixture ended before replying');
      if (value.startsWith('WEBVIEW_PAIR ')) return JSON.parse(value.slice('WEBVIEW_PAIR '.length));
    }
  };
  let tail = Promise.resolve();
  const send = request => {
    const response = tail.then(() => {
      peer.stdin.write(JSON.stringify(request) + '\n');
      return read();
    });
    tail = response.then(() => {});
    tail.catch(() => {});
    return response;
  };
  const close = () => {
    if (peer.exitCode === null) peer.stdin.end();
    return exit;
  };
  let initial;
  try {
    initial = await read();
    assert.equal(initial.device, 'device_22222222-2222-4222-8222-222222222222');
    assert.equal(initial.link?.length, 43);
  } catch (error) {
    await close();
    throw error;
  }
  const counts = { accept: 0, revoke: 0, ownerLists: 0, guestLists: 0, guestInvitations: 0 };
  const root = '/api/v2/';
  const members = 'devices/' + initial.device + '/shares';
  const api = async (request, who, headers) => {
    const url = new URL(request.url());
    const name = url.pathname.slice(root.length);
    if (!url.pathname.startsWith(root) || !(name === members || name.startsWith(members + '/') ||
        /^(shares\/|share-invitations[/:]|messages(?:$|\/))/.test(name))) return false;
    const method = request.method();
    const body = request.postData();
    const response = await send({ who, method, path: name + url.search, body: body ? JSON.parse(body) : null });
    if (name === 'share-invitations:accept') counts.accept++;
    if (name.startsWith(members + '/') && method === 'DELETE') counts.revoke++;
    if (who === 'owner' && name === members) counts.ownerLists++;
    if (who === 'guest' && name === 'shares/received') counts.guestLists++;
    if (who === 'guest' && name === 'share-invitations/received') counts.guestInvitations++;
    await request.respond({ status: response.status, headers, body: JSON.stringify(response) });
    return true;
  };
  return { api, close, counts, link: 'diandeng://share/' + initial.link, async verify() {
    assert.equal(counts.accept, 1);
    assert.equal(counts.revoke, 1);
    assert.equal((await send({ finish: true })).verified, true);
    assert.equal(await close(), 0);
  }};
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
  const receivedBefore = pair.counts.guestLists;

  result.step = 'owner revokes membership while recipient stays on received tab';
  await tap(row, owner);
  await waitVisible('device-share .member-copy', owner);
  const invitationsBefore = pair.counts.guestInvitations;
  const revoked = Date.now();
  await tap('device-share [aria-label="移除成员"]', owner);
  await guest.waitForFunction(s => !document.querySelector(s) &&
    !!document.querySelector('.received-devices') &&
    location.pathname === '/share-manager' &&
    window.initialManager === document.querySelector('app-share-manager'), { timeout: 15000 }, received);
  result.refreshGuestMs = Date.now() - revoked;
  assert.ok(pair.counts.guestLists >= receivedBefore + 2, 'Confirm removal against the directory twice');
  assert.equal(pair.counts.guestInvitations, invitationsBefore, 'Do not reload the invitation inbox on idle ticks');
  assert.equal(pair.counts.revoke, 1);
  await tap('device-share ion-back-button', owner);
  result.step = 'both inboxes show actor, event and device name from the gateway';
  for (const [target, text] of [[owner, '「小明」已接受你对「Cloud Lab🌱」的共享邀请。'],
    [guest, '设备所有者「小李」已撤销「Cloud Lab🌱」的共享。']]) {
    await tap(manager + ' ion-back-button', target);
    await waitVisible('ion-button.notice-button', target);
    const card = '.device-card-item[role="link"][data-id="device_22222222-2222-4222-8222-222222222222"]';
    assert.equal(await target.evaluate(s => !!document.querySelector(s), card), target === owner,
      'Removing access must drop only the recipient card');
    await tap('ion-button.notice-button', target);
    await waitFor(target, '.message-preview', text);
  }
  result.pair = { ...pair.counts };
}
