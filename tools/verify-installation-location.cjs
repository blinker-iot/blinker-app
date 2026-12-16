'use strict';
// Headless Chromium 80, previously built static app only. Intercept every URL,
// including the app origin. No listener, account, remote tile server or device.
// WEBVIEW80_RUNTIME_CHECK and WEBVIEW80_DRIVER: see docs/WEBVIEW80.md.
// node tools/verify-installation-location.cjs           # Sheet1 15: map selection
// node tools/verify-installation-location.cjs --panel   # Sheet1 18: persisted touch reorder
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const app = path.resolve(__dirname, '..');
const build = path.join(app, '.gis-build/legacy/browser');
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
const panelMode = process.argv.includes('--panel');
const evidenceRoot = path.join(app, '.gis-build', 'qa-legacy-editors');
const evidence = path.join(evidenceRoot, (panelMode ? '18-panel-' : '15-location-') + runId);
const origin = 'http://127.0.0.1:49172';
const id = 'device_00000000-0000-4000-8000-000000000015';
const tenantId = 'synthetic-tenant', name = '离线测试传感器';
const settings = '/device-manager/' + id;
const device = { logicalDeviceId:id, cloudEnabled:true, credentialVersion:1, locator:null,
  tenantId, name, deviceType:'bbp2', state:'active', createdAt:1000, updatedAt:1000 };
// Keep BBP/2 field kinds and canonical digest aligned with verify-gis-navigation.cjs.
const fingerprint = '3bac3cd66508c58386577665d6ec808427bc1052be1c0b4534d57b291fe95fac';
const manifest = { logicalDeviceId:id, tenantId, revision:1, fingerprint,
  fields:[{ id:1, key:'pm25', kind:0, type:1, access:1, constraints:{ unit:'µg/m³' } },
    { id:2, key:'temperature', kind:0, type:1, access:1, constraints:{ unit:'°C' } },
    { id:3, key:'position', kind:0, type:7, access:1, constraints:{ maxLength:8 }, telemetryMinimumIntervalMs:1000 }],
  updatedAt:1000 };
const consoleUrl = '/api/v2/devices/' + id + '/console';
const originalLayout = { schemaVersion:1,columns:8,revision:7,manifestFingerprint:fingerprint,style:'natural',
  widgets:['pm25','temperature'].map((key,index)=>({
    widgetId:'sensor-'+key, type:'value', variant:'number', endpointKey:key,
    title:index ? '室温' : '颗粒物', grid:{x:index*2,y:0,width:2,height:2}, options:{decimals:0},
  })) };
let deviceConsole = { logicalDeviceId:id,name,deviceType:'bbp2',revision:12,layout:originalLayout,
  uiConfig:{panelMode:'normal',hiddenEndpointKeys:[]}, defaultMode:'normal',availableModes:['normal'],
  capabilities:{canRead:true,canCommand:false,commandEndpointKeys:[],canEditConsole:true,canManageSharing:false} };
const config = { enabled:true, provider:'tianditu', version:1, layers:['base','annotation'], tileSize:256,
  minZoom:1, maxZoom:18, crs:'EPSG:3857', attribution:{ text:'天地图', href:'https://www.tianditu.gov.cn/' } };
let record = { logicalDeviceId:id, revision:4,
  location:{ longitude:1, latitude:1, coordinateSystem:'WGS84', source:'manual' }, updatedAt:1000 };
const report = { startedAt:new Date().toISOString(), build:'.gis-build/legacy/browser',
  syntheticOnly:true, networkForwarded:false, accepted:false, loaded:{}, actions:[], writes:[], reads:[],
  requests:[], tiles:0, denied:[], errors:[], screenshots:[], checks:{} };
const mime = { '.js':'text/javascript', '.css':'text/css', '.html':'text/html', '.png':'image/png', '.jpg':'image/jpeg',
  '.svg':'image/svg+xml', '.webp':'image/webp', '.woff2':'font/woff2', '.ttf':'font/ttf', '.json':'application/json' };
const sha = data => createHash('sha256').update(data).digest('hex');
const deviceApi = '/api/v2/devices/' + id;
const session = 'offline-fixture-session';
let browser, page, tile;
const screenshot = async label => {
  const image = await page.screenshot({ path:path.join(evidence,label+'.png') });
  report.screenshots.push({ label, sha256:sha(image) });
};
async function route(request) {
  const url = new URL(request.url());
  const pathname = decodeURIComponent(url.pathname), method = request.method(), headers = request.headers();
  const respond = (status,type,body) => request.respond({ status, body, headers:{
    'Content-Type':type, 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':origin,
    'Access-Control-Allow-Credentials':'true', 'Access-Control-Allow-Methods':'GET,OPTIONS,PUT',
    'Access-Control-Allow-Headers':headers['access-control-request-headers'] || 'authorization,content-type',
  } });
  const json = (data,status=200) => respond(status,'application/json',JSON.stringify({ status,data }));
  const deny = () => { report.denied.push({ method,path:pathname }); return request.abort(); };
  if (url.origin === origin && method === 'GET' && !pathname.startsWith('/api/')) {
    const file = path.resolve(build, '.'+(request.isNavigationRequest() ? '/index.html' : pathname));
    if (!file.startsWith(build+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return deny();
    const data = fs.readFileSync(file);
    if (/\.(js|css|html)$/.test(file)) report.loaded[path.basename(file)] = sha(data);
    return respond(200,mime[path.extname(file)] || 'application/octet-stream',data);
  }
  if (url.origin !== 'http://127.0.0.1:17000' || !pathname.startsWith('/api/')) return deny();
  if (method === 'OPTIONS') return respond(204,'text/plain','');
  if (method === 'GET' && pathname.startsWith('/api/v2/maps/tiles/')) {
    report.tiles++;
    return respond(200,'image/png',tile);
  }
  report.requests.push({ method,path:pathname });
  if (panelMode && pathname === consoleUrl) {
    assert.equal(headers.authorization,'Bearer '+session,'fixture auth only');
    if (method === 'GET') {
      report.reads.push({revision:deviceConsole.revision, layout:deviceConsole.layout});
      return json(deviceConsole);
    }
    if (method === 'PUT') {
      const data = JSON.parse(request.postData());
      report.writes.push(data);
      assert.equal(report.writes.length,1);
      assert.deepEqual(Object.keys(data).sort(),['expectedRevision','layout','uiConfig']);
      assert.deepEqual(data.uiConfig,{panelMode:'normal'});
      assert.equal(data.expectedRevision,deviceConsole.revision);
      const next = data.layout;
      assert.equal(next.revision,originalLayout.revision);
      assert.equal(next.manifestFingerprint,fingerprint);
      assert.equal(next.widgets.length,2);
      // The only permitted change is placement; title, options and binding
      // identity survive a drag, independent of the serialized array order.
      assert.deepEqual({...next,widgets:[]},{...originalLayout,widgets:[]});
      for (const [i,widget] of originalLayout.widgets.entries()) {
        const moved = next.widgets.find(w=>w.widgetId===widget.widgetId);
        assert.deepEqual(moved,{...widget,grid:originalLayout.widgets[1-i].grid});
      }
      deviceConsole = { ...deviceConsole,revision:13,layout:{...next,revision:8} };
      return json(deviceConsole);
    }
  }
  if (!panelMode && pathname === deviceApi+'/location') {
    assert.equal(headers.authorization,'Bearer '+session,'fixture auth only');
    if (method === 'GET') {
      report.reads.push(record);
      return json(record);
    }
    if (method === 'PUT') {
      const data = JSON.parse(request.postData());
      assert.deepEqual(Object.keys(data).sort(), ['expectedRevision','location']);
      assert.equal(data.expectedRevision, record.revision);
      const point = data.location;
      assert.deepEqual(point,{ longitude:point.longitude, latitude:point.latitude, coordinateSystem:'WGS84', source:'manual' });
      assert.ok(Number.isFinite(point.latitude) && Math.abs(point.latitude)<=90);
      assert.ok(Number.isFinite(point.longitude) && Math.abs(point.longitude)<=180);
      report.writes.push(data);
      record = { logicalDeviceId:id, revision:record.revision+1, location:point, updatedAt:2000 };
      return json(record);
    }
  }
  if (method !== 'GET') return deny();
  if (pathname === '/api/v1/auth/me') return json({ id:'synthetic-owner', nickname:'本地测试', email:'qa@local.test',
    phone:null, avatar:null, permissions:[], rbac_permissions:[], subscription_plan:null, entitlements:{'iot.devices':1} });
  if (pathname === '/api/v2/devices') return json({devices:[device]});
  if (pathname === '/api/v2/shares/received') return json({devices:[]});
  if (pathname === '/api/v2/maps/config') return json(config);
  if (pathname === deviceApi+'/manifest') return json(manifest);
  if (pathname === deviceApi+'/state') return json({logicalDeviceId:id, tenantId, manifestFingerprint:fingerprint, revision:1,
    values:{ pm25:{ type:1,cbor:'Fw',value:23 },temperature:{ type:1,cbor:'Cg',value:10 } },updatedAt:1001 });
  if (['/api/v2/account/regions','/api/v2/account/connection',deviceApi+'/ui-config',
    '/api/v2/messages','/api/v2/messages/unread-summary'].includes(pathname)) return json({devices:[],regions:[],revision:0});
  return deny();
}

const sel = 'app-device-location ';
const pin = sel+'.blinker-location-pin';
const wait = selector => page.waitForSelector(selector,{ visible:true });
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function tap(selector,text='') {
  const handle = await page.waitForFunction((s,t) => [...document.querySelectorAll(s)]
    .find(el=>el.offsetWidth && !el.disabled && el.textContent.includes(t)),{},selector,text);
  const button = handle.asElement();
  await button.evaluate(el=>el.scrollIntoView({block:'center'}));
  await page.waitForFunction(el=>{
    const r=el.getBoundingClientRect();
    return !el.disabled && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
  },{},button);
  await sleep(100);
  await button.tap();
  report.actions.push({tap:selector,text});
  await handle.dispose();
}
async function enter() {
  await page.goto(origin+settings,{waitUntil:'domcontentloaded'});
  await tap('app-device-settings app-menu-list button.menu-row','地理位置');
  await wait(pin);
  await wait(sel+'.leaflet-tile-loaded');
  await wait(sel+'button.edit');
  await sleep(500);
  assert.equal(new URL(page.url()).pathname,settings+'/location');
  assert.equal(await page.$eval(sel+'.source-switch button',b=>b.getAttribute('aria-pressed')),'true');
}
async function readEditor() {
  const lng = sel+'input[name="longitude"]', lat = sel+'input[name="latitude"]';
  if (!await page.$(sel+'.coordinate-entry[open]')) await tap(sel+'.coordinate-entry summary');
  await wait(lng);
  return page.evaluate((a,b)=>({longitude:Number(document.querySelector(a).value),latitude:Number(document.querySelector(b).value)}),lng,lat);
}
async function installation() {
  await enter();
  await screenshot('01-installation');
  assert.deepEqual(report.writes,[]);
  await tap(sel+'button.edit');
  await wait(sel+'.location-map.is-editable');
  await sleep(450);
  const p = await page.$eval(pin,el=>{
    const r=el.getBoundingClientRect();
    // Relative displacement at zoom 15; deselecting the current marker matters.
    return {x:Math.round(r.left+r.width/2+69),y:Math.round(r.bottom-60)};
  });
  assert.ok(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('.map-canvas')!=null,p));
  await page.touchscreen.tap(p.x,p.y);
  report.actions.push({mapTap:p});
  await page.waitForFunction(s=>!document.querySelector(s)?.disabled,{},sel+'button.save');
  await sleep(400);
  await screenshot('02-selected');
  const picked = await readEditor();
  assert.ok(picked.longitude>1 && picked.longitude<1.01 && picked.latitude>1 && picked.latitude<1.01);
  assert.deepEqual(report.writes,[]);
  report.checks.mapSelection = picked;
  await screenshot('03-coordinates');
  await tap(sel+'button.save');
  await wait(sel+'button.edit');
  await wait(sel+'p.notice');
  assert.equal((await page.$eval(sel+'p.notice',e=>e.textContent)).trim(),'位置已保存');
  assert.deepEqual(report.writes,[{ expectedRevision:4,location:{...picked,coordinateSystem:'WGS84',source:'manual'} }]);
  await screenshot('04-saved');
  assert.equal(await page.evaluate(()=>window.__positionCalls),0);
  const readCount = report.reads.length;
  await page.evaluate(()=>{ localStorage.clear(); sessionStorage.clear(); });
  await enter();
  assert.ok(report.reads.length > readCount);
  assert.equal(report.reads.at(-1).revision,5);
  await tap(sel+'button.edit');
  await sleep(300);
  assert.deepEqual(await readEditor(),picked);
  report.checks.reopenedAfterFreshGet = true;
  await screenshot('05-reopened');
  await tap(sel+'button.cancel');
  await wait(sel+'button.edit');
  assert.equal(report.writes.length,1);
  assert.equal(await page.evaluate(()=>window.__positionCalls),0);
  assert.ok(report.tiles>0);
}
async function panel(cdp) {
  const route = origin+'/device/'+id;
  const view = 'app-device app-page-layout-panel .cell';
  const editor = 'app-device app-panel-editor .panel .cell';
  async function cells(selector) {
    await page.waitForFunction(s=>document.querySelectorAll(s+' .hd-t').length===2,{},selector);
    await sleep(500);
    return page.$$eval(selector,els=>els.map(el=>{
      const r=el.getBoundingClientRect();
      return {title:el.querySelector('.hd-t').textContent.trim(),x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};
    }).sort((a,b)=>a.y-b.y || a.x-b.x));
  }
  await page.goto(route,{waitUntil:'domcontentloaded'});
  const before=await cells(view);
  assert.deepEqual(before.map(c=>c.title),['颗粒物','室温']);
  await screenshot('01-device');
  await tap('app-device ion-button[title="编辑页面"]');
  const [from,to] = await cells(editor);
  assert.ok(from.x<to.x && from.y===to.y);
  await screenshot('02-editor');
  const touch = async (type,x,y) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints:
    type==='touchEnd'?[]:[{ x,y,force:1,radiusX:3,radiusY:3,id:1 }]});
  await touch('touchStart',from.x,from.y);
  await sleep(150);
  for (let i=1;i<=18;i++) {
    await touch('touchMove',Math.round(from.x+(to.x-from.x)*i/18),from.y);
    await sleep(24);
  }
  await sleep(270);
  await touch('touchEnd');
  report.actions.push({touchDrag:{from,to}});
  const moved=await cells(editor);
  report.checks.dragged=moved;
  assert.deepEqual(moved.map(c=>c.title),['室温','颗粒物']);
  assert.deepEqual(report.writes,[]);
  await screenshot('03-dragged');
  await tap('app-device ion-buttons[slot="end"] ion-button.panel-edit-action');
  await wait(view);
  assert.equal(report.writes.length,1);
  assert.deepEqual((await cells(view)).map(c=>c.title),moved.map(c=>c.title));
  await screenshot('04-saved');
  const previousReads=report.reads.length;
  // A fresh document must show the saved order with no cached panel.
  await page.evaluate(()=>{ localStorage.clear(); sessionStorage.clear(); });
  await page.goto(route,{waitUntil:'domcontentloaded'});
  const reopened=await cells(view);
  assert.ok(report.reads.length > previousReads);
  assert.equal(report.reads.at(-1).revision,13);
  assert.equal(report.reads.at(-1).layout.revision,8);
  assert.deepEqual(reopened.map(c=>c.title),moved.map(c=>c.title));
  assert.equal(report.writes.length,1);
  report.checks.reopenedAfterFreshGet = true;
  await screenshot('05-reopened');
}
async function run() {
  assert.ok(fs.existsSync(path.join(build,'index.html')));
  fs.mkdirSync(evidenceRoot,{recursive:true});
  fs.mkdirSync(evidence);
  report.toolSha256=sha(fs.readFileSync(__filename));
  const runtime = require(process.env.WEBVIEW80_RUNTIME_CHECK).assertRuntime();
  browser = await require(process.env.WEBVIEW80_DRIVER).launch({ executablePath:runtime.executable, headless:true,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:0','--proxy-bypass-list=<-loopback>'] });
  report.browser = await browser.version();
  assert.match(report.browser,/^HeadlessChrome\/80\./);
  page = await browser.newPage();
  await page.setViewport({ width:360,height:720,isMobile:true,hasTouch:true });
  page.setDefaultTimeout(9000);
  await page.setRequestInterception(true);
  const cdp = await page.target().createCDPSession();
  await cdp.send('Network.setBypassServiceWorker', {bypass:true});
  tile = Buffer.from(await page.evaluate(()=>{
    const c=document.createElement('canvas');c.width=c.height=256;
    const g=c.getContext('2d');g.fillStyle='#e1f3ee';g.fillRect(0,0,256,256);g.strokeStyle='#b9ded1';g.strokeRect(0,0,256,256);
    g.font='14px sans-serif';g.fillStyle='#6f9b8c';g.fillText('离线合成地图',84,130);
    return c.toDataURL().split(',')[1];
  }),'base64');
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('request',r=>route(r).catch(async error=>{
    if (!/cancel|closed|not found|already handled/i.test(error.message)) report.errors.push(error.message);
    await r.abort().catch(()=>{});
  }));
  await page.evaluateOnNewDocument(token=>{
    window.WebSocket = class { constructor(){ throw Error('no network transport'); } };
    localStorage.setItem('service-region','Development');
    sessionStorage.setItem('blinker-dev-web-session',JSON.stringify({uuid:'synthetic-owner',accessToken:token,
      refreshToken:'offline-refresh',tokenType:'Bearer'}));
    window.__positionCalls=0;
    navigator.geolocation.getCurrentPosition=()=>{ ++window.__positionCalls; throw Error('unexpected location'); };
  },session);
  report.row = panelMode ? 18:15;
  if (panelMode) await panel(cdp);
  else await installation();
  assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.denied,[]);
  report.accepted = true;
}
run().catch(async e=>{
  report.failure=e.message.slice(0,400);
  if (page && !page.isClosed()) {
    await screenshot('failure').catch(()=>{});
    report.route=await page.evaluate(()=>location.pathname).catch(()=>null);
    report.dom=await page.evaluate(()=>[...document.querySelectorAll('app-device,app-device-v2-page,app-page-layout-panel,.cell,.hd-t,.widget-edit,app-panel-editor,.panel-edit-action')].map(el=>[el.localName,el.className,el.getAttribute('aria-label')])).catch(()=>null);
  }
  process.exitCode=1;
}).finally(async()=>{
  await browser?.close();
  report.finishedAt=new Date().toISOString();
  fs.writeFileSync(path.join(evidence,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  const { loaded, screenshots, requests, reads, ...status }=report;
  console.log(evidence,JSON.stringify(status));
});
