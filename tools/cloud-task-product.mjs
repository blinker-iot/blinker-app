// Node side of a strictly loopback gateway integration test.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const id = 'device_11111111-1111-4111-8111-111111111111';
assert.equal(fixture.id, id);
assert.equal(typeof fixture.coldWrite, 'boolean');
assert.match(fixture.base, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api\/v2$/);
assert.ok(/^Bearer [A-Za-z0-9_-]{22}$/.test(fixture.auth));

// Compile the actual application services in memory, without an APK or a
// build-time production profile. The gateway creates a single-use test owner.
const driver = await build({
  bundle: true, platform:'node', format:'cjs', write:false, tsconfig:'tsconfig.app.json',
  stdin: {contents: `
    import '@angular/compiler';
    import { HttpClient, HttpResponse, HttpHeaders } from '@angular/common/http';
    import { BehaviorSubject, Subject, Observable } from 'rxjs';
    import { API } from './src/app/configs/api.config';
    import { DeviceTaskClient, HttpTaskApi } from './src/app/core/device-v2/tasks/client';
    import { cloudSnapshotSelector } from './src/app/core/device-v2/tasks/cloud-snapshot-profile';
    import { TimerService } from './src/app/sections/device/device-timer/timer.service';
    export { TimerService, API, DeviceTaskClient, HttpTaskApi, cloudSnapshotSelector, HttpClient, HttpResponse, HttpHeaders, BehaviorSubject, Subject, Observable };
  `,loader:'ts',resolveDir: process.cwd()},
});
const dom = new JSDOM('<!doctype html><html><body></body></html>',{url:'https://localhost/'});
for (const name of ['window','document','location','localStorage','sessionStorage','HTMLElement','customElements','self']) {
  Object.defineProperty(globalThis,name,{configurable:true,value:dom.window[name]});
}
const mod = {exports:{}};
new Function('module','exports','require',driver.outputFiles[0].text)(mod,mod.exports,createRequire(import.meta.url));
const { TimerService, API, DeviceTaskClient, HttpTaskApi, cloudSnapshotSelector,
  HttpClient, HttpResponse, HttpHeaders, BehaviorSubject, Subject, Observable } = mod.exports;
const data = {auth: {uuid: 'cloud-owner'}, sessionEpoch: 1, authDataChanged: new Subject(),
  device: {dict: {[id]: {config: {mode: 'bbp2'}}}}};
const account = () => ({authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: 1});
const scope = JSON.stringify({contract:'device-task-snapshot/1',bindings:[
  {authority: API.BASE_URL,accountId:data.auth.uuid,deviceId:id,capacity:4},
]});
const seen = [];
const expected = ['snapshot','create','snapshot','remove','snapshot'];
if (fixture.coldWrite) expected.push('remove','snapshot');
let deletion;
// Only replace the native HTTP transport and session injection. Do not follow
// redirects or send any request to the authority embedded in the app.
const http = new HttpClient({handle(request) {
  return new Observable(sub => {
    const path = new URL(request.urlWithParams).pathname;
    assert.equal(request.method,'POST');
    const prefix = '/api/v2/devices/' + id + '/tasks:';
    assert.ok(path === prefix + 'snapshot' || path === prefix + 'execute');
    const op = path.endsWith(':snapshot') ? 'snapshot' : request.body.operation;
    assert.equal(op, expected[seen.length]);
    if (op === 'remove') {
      if (deletion) assert.deepEqual(request.body, deletion);
      else deletion = structuredClone(request.body);
    }
    seen.push(op);
    const controller = new AbortController();
    fetch(new URL(fixture.base).origin + path, {
      method: 'POST', signal: controller.signal, redirect: 'error',
      headers: {'Content-Type':'application/json','X-Region':'China',Authorization:fixture.auth},
      body: JSON.stringify(request.body),
    }).then(async r => {
      assert.equal(r.status,200);
      const headers = new HttpHeaders(Object.fromEntries(r.headers));
      const body = await r.json();
      if (fixture.coldWrite && seen.length === 4) {
        assert.equal(body.state, 'rejected');
        assert.equal(body.result.reason, 'write-budget');
      } else {
        assert.notEqual(body.state, 'rejected');
      }
      sub.next(new HttpResponse({status:r.status,headers,body}));
      sub.complete();
    }).catch(e => sub.error(e));
    return () => controller.abort();
  });
}});
const logs = new Map();
const journal = {
  getItem: k => logs.get(k) ?? null, setItem: (k,v) => logs.set(k,v), removeItem: k => logs.delete(k),
  compareAndSet(k,expected,next) {
    if (this.getItem(k) !== expected) return false;
    if (next === null) this.removeItem(k); else this.setItem(k,next);
    return true;
  },
};
const api = new HttpTaskApi(http, cloudSnapshotSelector(account, scope));
assert.ok(api.supportsSnapshot(id));
const client = new DeviceTaskClient(api, journal, account);
const page = new TimerService(client, data, {load: () => undefined}, {active:new BehaviorSubject(true)});
async function table(revision,count) {
  // write() resolves at confirmed submission. The page starts its own
  // readback, so wait for it without issuing an extra request.
  const deadline = performance.now() + 3100;
  while (page.readbackBusy && performance.now() < deadline) await delay(5);
  assert.ok(!page.readbackBusy, 'readback stalled');
  assert.ok(page.ready && !page.busy && !page.pending && !page.error, 'failed after ' + seen.join(',') + ' ' + page.error);
  assert.equal(page.revision,revision);
  assert.equal(page.capacity,4);
  assert.equal(page.records.length,count);
  assert.ok(page.canCreate);
}
try {
  const definition = {enabled:false,key:'power',valueType:'boolean',value:true,
    schedule:{kind:'countdown',durationMillis:60000}};
  const start = performance.now();
  await page.open(id);
  const times = [performance.now()-start];
  await table(0,0);
  assert.ok(await page.write({operation:'create',definition,expectedRevision:page.revision}), page.error);
  await table(1,1);
  assert.deepEqual(page.records[0].definition,definition);
  times.push(page.timings.submissionMs,page.timings.refreshMs);
  const remove = {operation:'remove',taskId:page.records[0].taskId,expectedRevision:page.revision};
  const accepted = await page.write(remove);
  if (fixture.coldWrite) {
    assert.equal(accepted, false);
    assert.ok(page.error && !page.readbackBusy && !page.canWrite, 'expected refusal');
    assert.ok(!page.readbackCode && !page.error.includes('回读失败'), page.error);
    assert.deepEqual(page.pending, deletion);
    assert.equal(logs.size, 1);
    times.push(page.timings.submissionMs);
    // Leave the page idle for a full write interval. There must be no
    // unattended resubmission. Simulate separate refresh and retry clicks.
    await delay(6100);
    assert.equal(seen.length, 4);
    assert.ok(page.canRefresh);
    await page.refresh();
    assert.ok(page.ready && page.canRetry && !page.canWrite, page.error);
    assert.deepEqual(page.pending, deletion);
    assert.equal(page.revision, 1);
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0].taskId, remove.taskId);
    assert.deepEqual(page.records[0].definition, definition);
    times.push(page.timings.refreshMs);
    assert.ok(await page.retry(), page.error);
  } else {
    assert.ok(accepted, page.error);
  }
  await table(2,0);
  times.push(page.timings.submissionMs,page.timings.refreshMs);
  assert.deepEqual(seen, expected);
  assert.equal(logs.size,0);
  console.log('DEVICE_TIMER app_ms=' + JSON.stringify(times.map(Math.round)));
  assert.ok(times.every(t => Number.isFinite(t) && t > 0 && t < 3000));
} finally {
  page.ngOnDestroy();
  dom.window.close();
}
