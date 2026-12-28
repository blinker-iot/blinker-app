'use strict';
// Offline Chromium 80. Intercept every URL, including the app origin.
// --card uses real same-tree Angular sources with synthetic transport streams.
// --baseline reproduces the previous static app's loss of custom layout.
// Default expects the fixed static app. Do not pass --baseline for acceptance.
// WEBVIEW80_RUNTIME_CHECK and WEBVIEW80_DRIVER: see docs/WEBVIEW80.md.
// node tools/verify-offline-transport.cjs
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const app = path.resolve(__dirname, '..');
const build = path.resolve(app, process.env.OFFLINE_APP_BUILD || '.gis-build/legacy/browser');
const cardOnly = process.argv.includes('--card');
const baseline = process.argv.includes('--baseline');
assert.ok(!(cardOnly && baseline));
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
let fault = 'none';
const evidenceRoot = path.join(app, '.gis-build', 'qa-offline-transport');
const evidence = path.join(evidenceRoot, (cardOnly ? 'card-' : baseline ? 'baseline-' : 'offline-') + runId);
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
const report = { startedAt:new Date().toISOString(), build:path.relative(app,build), mode:cardOnly?'card-source':baseline?'loss-reproduction':'app',
  syntheticOnly:true, networkForwarded:false, accepted:false, loaded:{}, actions:[], writes:[], reads:[],
  requests:[], tiles:0, denied:[], errors:[], screenshots:[], checks:{} };
const mime = { '.js':'text/javascript', '.css':'text/css', '.html':'text/html', '.png':'image/png', '.jpg':'image/jpeg',
  '.svg':'image/svg+xml', '.webp':'image/webp', '.woff2':'font/woff2', '.ttf':'font/ttf', '.json':'application/json' };
const sha = data => createHash('sha256').update(data).digest('hex');
const deviceApi = '/api/v2/devices/' + id;
const session = 'offline-fixture-session';
let browser, page;
const screenshot = async label => {
  const image = await page.screenshot({ path:path.join(evidence,label+'.png') });
  report.screenshots.push({ label, sha256:sha(image) });
};
async function route(request) {
  const url = new URL(request.url());
  const pathname = decodeURIComponent(url.pathname), method = request.method(), headers = request.headers();
  const respond = (status,type,body) => request.respond({ status, body, headers:{
    'Content-Type':type, 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':origin,
    'Access-Control-Allow-Credentials':'true', 'Access-Control-Allow-Methods':'GET,OPTIONS',
    'Access-Control-Allow-Headers':headers['access-control-request-headers'] || 'authorization,content-type',
  } });
  const json = (data,status=200) => respond(status,'application/json',JSON.stringify({ status,data }));
  const deny = () => { report.denied.push({ method,path:pathname }); return request.abort(); };
  if (url.origin === origin && method === 'GET' && !pathname.startsWith('/api/')) {
    if (pathname==='/fixture') {
      const styles=fs.readdirSync(build).find(s=>/^styles.*css$/.test(s));
      return respond(200,'text/html','<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/'+styles+'"><link rel="stylesheet" href="/fontawesome6/css/all.min.css"><body><fixture-root style="display:block;width:156px;margin:24px"></fixture-root></body></html>');
    }
    const file = path.resolve(build, '.'+(request.isNavigationRequest() ? '/index.html' : pathname));
    if (!file.startsWith(build+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return deny();
    const data = fs.readFileSync(file);
    if (/\.(js|css|html)$/.test(file)) report.loaded[path.basename(file)] = sha(data);
    return respond(200,mime[path.extname(file)] || 'application/octet-stream',data);
  }
  if (url.origin !== 'http://127.0.0.1:17000' || !pathname.startsWith('/api/')) return deny();
  if (method === 'OPTIONS') return respond(204,'text/plain','');
  report.requests.push({fault,method,path:pathname});
  if (method !== 'GET') return deny();
  if (fault==='all' || fault!=='none' && pathname===consoleUrl
    || fault==='device' && [deviceApi+'/manifest',deviceApi+'/state'].includes(pathname)) {
    return respond(503,'application/json',JSON.stringify({status:503,code:'DEVICE_V2_TEMPORARILY_UNAVAILABLE',message:'ERR_GATEWAY_FIXTURE'}));
  }
  if (pathname===consoleUrl) return json(deviceConsole);
  if (pathname === '/api/v1/auth/me') return json({ id:'synthetic-owner', nickname:'本地测试', email:'qa@local.test',
    phone:null, avatar:null, permissions:[], rbac_permissions:[], subscription_plan:null, entitlements:{'iot.devices':1} });
  if (pathname === '/api/v2/devices') return json({devices:[device]});
  if (pathname === '/api/v2/shares/received') return json({devices:[]});
  if (pathname === deviceApi+'/manifest') return json(manifest);
  if (pathname === deviceApi+'/state') return json({logicalDeviceId:id, tenantId, manifestFingerprint:fingerprint, revision:1,
    values:{ pm25:{ type:1,cbor:'Fw',value:23 },temperature:{ type:1,cbor:'Cg',value:10 } },updatedAt:1001 });
  if (['/api/v2/account/regions','/api/v2/account/connection',deviceApi+'/ui-config',
    '/api/v2/messages','/api/v2/messages/unread-summary'].includes(pathname)) return json({devices:[],regions:[],revision:0});
  return deny();
}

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

async function offline() {
  const direct = origin + '/device/' + id;
  const home = origin + '/home/device';
  const card = '.device-card .device-status';
  const panel = 'app-device app-page-layout-panel .cell';
  const button = 'app-device ion-button[title="设备设置"]';
  const back = 'app-device ion-back-button';
  const capture = async label => {
    await sleep(450);
    const result = await page.evaluate(() => {
      const visible = e => e.offsetWidth && e.offsetHeight && !e.closest('.ion-page-hidden');
      const found = s => [...document.querySelectorAll(s)].filter(visible);
      const heading = found('app-device ion-title')[0];
      return {
        path:location.pathname, heading:heading?.innerText.trim(),
        card:found('.device-card .device-status').map(el=>({title:el.title,icon:el.querySelector('i')?.className})),
        nearby:found('.device-card .device-nearby').map(el=>el.title),
        titles:found('app-page-layout-panel .cell .hd-t').map(el=>el.textContent.trim()),
        notes:found('.notice,.connection-empty').map(el=>el.innerText.trim()),
        codes:document.body.innerText.match(/\b(?:DEVICE_|HTTP_|BBP_|GATEWAY_|ERR_|NETWORK_|BLE_)[A-Z0-9_]+/g) || [],
        buttons:found('app-device ion-button, app-device ion-back-button').map(el=>[el.title||el.localName,!!el.disabled]),
        waiting:found('app-device ion-spinner').length,
        cacheKeys:Object.keys(localStorage).filter(k=>/manifest|capabilit/i.test(k)).length,
      };
    });
    await screenshot(label);
    report.checks[label]=result;
    return result;
  };
  await page.goto(home,{waitUntil:'domcontentloaded'});
  await wait(card);
  await capture('01-home');
  await tap('.device-card-item[role="link"]');
  await wait(panel);
  await capture('02-first');
  await tap(back);
  await wait(card);
  await page.waitForFunction(()=>location.pathname==='/home/device');
  await capture('03-back');
  fault = 'console';
  await tap('.device-card-item[role="link"]');
  await wait('app-device .v2-content');
  await sleep(1200);
  await capture('04-outage');
  await tap(button);
  await wait('app-device-settings .device-card');
  await capture('05-settings');
  await tap('app-device-settings ion-back-button');
  await wait('app-device .v2-content');
  await capture('06-return');
  fault='device';
  await page.goto(direct,{waitUntil:'domcontentloaded'});
  await wait('app-device .v2-content');
  await sleep(1400);
  await capture('07-reload');
  await sleep(7500);
  await capture('08-settled');
  await tap(back);
  await wait(card);
  await capture('09-back');
  fault='all';
  await page.goto(direct,{waitUntil:'domcontentloaded'});
  await sleep(3500);
  await capture('10-no-cloud');
  const checks=report.checks;
  assert.equal(checks['01-home'].card.length,1);
  assert.ok(checks['01-home'].card[0].icon.includes('fa-wifi'));
  assert.equal(checks['01-home'].nearby.length,0);
  assert.equal(checks['05-settings'].path,settings);
  assert.equal(checks['09-back'].path,'/home/device');
  assert.ok(report.requests.some(r=>r.fault==='console' && r.path===consoleUrl));
  assert.ok(report.requests.some(r=>r.fault==='device' && r.path===deviceApi+'/manifest'));
  assert.ok(report.requests.some(r=>r.fault==='all' && r.path==='/api/v1/auth/me'));
  for (const [label,s] of Object.entries(checks)) {
    assert.deepEqual(s.codes,[],label+' raw error');
    if (!s.path.startsWith('/device/')) continue;
    assert.ok(s.cacheKeys && s.titles.length && !s.waiting,label+' not readable');
    assert.ok(s.notes.some(t=>t.includes('仅供查看')),label+' missing read-only notice');
    assert.ok(s.buttons.some(([key,disabled])=>key==='ion-back-button' && !disabled),label+' exit disabled');
  }
  const first=checks['02-first'].titles;
  assert.deepEqual(first,['颗粒物','室温']);
  for (const key of ['04-outage','06-return']) {
    if (baseline) assert.notDeepEqual(checks[key].titles,first,key+' no longer reproduces');
    else {
      assert.deepEqual(checks[key].titles,first,key+' lost verified owner layout');
      assert.ok(checks[key].notes.some(n=>n.includes('上次')),key+' missing preview label');
    }
  }
  // Fresh document: the owner layout is intentionally not in persistent storage.
  assert.notDeepEqual(checks['08-settled'].titles,first);
  if (!baseline) assert.ok(checks['08-settled'].notes.some(n=>n.includes('默认布局')));
  report.checks.customLayoutRetained = JSON.stringify(checks['04-outage'].titles)===JSON.stringify(first);
}

async function cardTests() {
  const { createRequire } = require('node:module');
  const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
  const result = await require('esbuild').build({
    absWorkingDir:app, entryPoints:['tools/verify-deviceblock-transport.fixture.ts'], write:false,
    bundle:true, format:'iife', platform:'browser', target:'chrome80', tsconfig:'tsconfig.webview80.json',
    logLevel:'silent', plugins:[{name:'component-resources', setup(builder) {
      builder.onLoad({filter:/[\\/]src[\\/].*\.ts$/},({path:file})=>{
        if (file.includes('node_modules')) return;
        const relative = name=>path.resolve(path.dirname(file),name);
        const style = name=>JSON.stringify(sass.compile(relative(name),{loadPaths:[path.join(app,'node_modules')],logger:sass.Logger.silent}).css);
        const contents=fs.readFileSync(file,'utf8')
          .replace(/templateUrl:\s*['"](.+?)['"]/g,(_,name)=>'template:'+JSON.stringify(fs.readFileSync(relative(name),'utf8')))
          .replace(/styleUrls:\s*\[\s*['"](.+?)['"]\s*\]/g,(_,name)=>'styles:['+style(name)+']')
          .replace(/styleUrl:\s*['"](.+?)['"]/g,(_,name)=>'styles:['+style(name)+']');
        return {loader:'ts',contents};
      });
    }}],
  });
  report.bundle=sha(result.outputFiles[0].contents);
  report.fixtureSha256=sha(fs.readFileSync(path.join(app,'tools/verify-deviceblock-transport.fixture.ts')));
  await page.goto(origin+'/fixture',{waitUntil:'load'});
  await page.addScriptTag({content:result.outputFiles[0].text});
  await page.waitForFunction(()=>window.reportConnectivity);
  const long = '三楼办公室南侧实验设备传感器';
  for (const [key,inputs,title,icon,near] of [
    ['cloud-nearby',{nearby:true},'云端已同步','fa-wifi',true],
    ['cloud-available',{},'云端已同步','fa-wifi',false],
    ['cloud-alias',{alias:true,access:false},'云端已同步','fa-wifi',true],
    ['no-grant',{nearby:true,access:false},'云端已同步','fa-wifi',false],
    ['adapter-off',{adapter:false,nearby:true},'云端已同步','fa-wifi',false],
    ['app-hidden',{active:false,nearby:true},'云端已同步','fa-wifi',false],
    ['ble-primary',{ble:'ready',nearby:true},'蓝牙已连接','fa-bluetooth-b',false],
    ['lan-nearby',{lan:true,nearby:true,cloudReachable:false},'局域网已同步','fa-network-wired',true],
    ['cloud-lost',{cloudReachable:false,nearby:true,fresh:false},'离线','fa-wifi',true],
    ['long-cloud',{name:long,nearby:true},'云端已同步','fa-wifi',true],
  ]) {
    await page.evaluate(s=>window.reportConnectivity(s),inputs);
    await sleep(180);
    const state = await page.evaluate(()=>{
      const card = document.querySelector('.device-card');
      const status = card.querySelector('.device-status'), nearby=card.querySelector('.device-nearby');
      const xy = el=> {
        if (!el) return null;
        const {x,y,width,height}=el.getBoundingClientRect();
        return [x,y,width,height].map(Math.round);
      };
      return {title:status.title,aria:status.getAttribute('aria-label'),
        icon:status.querySelector('i').className,
        nearby:nearby?.getAttribute('aria-label') || nearby?.title || '',badge:nearby?.textContent.trim() || '',
        boxes:[card,card.querySelector('.device-name-text'),nearby,status].map(xy)};
    });
    report.checks[key]=state;
    await screenshot(key);
    assert.equal(state.title,title,key);
    assert.equal(state.aria,title,key);
    assert.ok(state.icon.split(' ').includes(icon),key);
    assert.equal(state.nearby,near ? '蓝牙在附近，非当前控制通道' : '',key);
    assert.equal(state.badge,near ? '附近' : '',key);
    const [box,nameRect,badge,primary]=state.boxes;
    assert.ok(primary[0]+primary[2]<=box[0]+box[2]-4,key+' primary icon clipped');
    if (near) assert.ok(badge[0]>=nameRect[0]+nameRect[2] && badge[0]+badge[2]<=primary[0],key+' primary badge overlap');
  }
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
  if (cardOnly) await cardTests(); else await offline();
  assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.denied,[]);
  report.accepted = !baseline;
  report.baselineReproduced = baseline;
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
  const { loaded, screenshots, requests, reads, checks, ...status }=report;
  console.log(evidence,JSON.stringify(status));
});
