'use strict';
// Browser-only synthetic responses to the real public Manifest/State reads.
// No Angular private fields, injector overrides or live device connections.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {execFileSync}=require('node:child_process'),{createHash}=require('node:crypto');
const legacy=process.argv.includes('--legacy80');
const app=path.resolve(__dirname,'..');
const build=path.resolve(app,process.env.GIS_BUILD || (legacy?'.gis-build/legacy/browser':'.gis-build/browser'));
const evidence=path.resolve(app,process.env.GIS_EVIDENCE || '.gis-build/evidence');
fs.mkdirSync(evidence,{recursive:true});
const resultFile=path.join(evidence,legacy?'gis-legacy80.json':'gis-parity.json');
const captureVisuals=!process.argv.includes('--functional-only');
const ids=[1,2,3].map(n=>'device_00000000-0000-4000-8000-'+String(n).padStart(12,'0'));
const names=['本地合成传感器 1 · 很长的设备名称','本地合成传感器 2','本地合成传感器 3'];
const devices=ids.map((logicalDeviceId,index)=>({logicalDeviceId,cloudEnabled:true,credentialVersion:1,locator:null,
 tenantId:'synthetic-tenant',name:names[index],deviceType:'bbp2',state:'active',createdAt:1000,updatedAt:1000}));
const config={enabled:true,provider:'tianditu',version:1,layers:['base','annotation'],tileSize:256,minZoom:1,maxZoom:18,
 crs:'EPSG:3857',attribution:{text:'天地图',href:'https://www.tianditu.gov.cn/'}};
const report={startedAt:new Date().toISOString(),
 commit:execFileSync('git',['rev-parse','HEAD'],{cwd:app,encoding:'utf8'}).trim(),syntheticOnly:true,
 scope:'normal local app routes and public authenticated Manifest/State HTTP contracts; synthetic tiles and browser geolocation; no native/provider/device acceptance',
 privateDiOrAngularMutation:false,passed:false,unexpectedExternalAttempts:0,externalNavigationCaptured:0,checks:{},requests:[],screenshots:[],consoleErrors:[]};
report.sourceHashes=Object.fromEntries(['src/app/sections/gis/gis.page.ts','src/app/core/services/device-v2.service.ts',
 'src/app/core/components/location-map/location-map.component.ts','src/app/core/maps/vendor/leaflet.markercluster.js']
 .map(file=>[file,createHash('sha256').update(fs.readFileSync(path.join(app,file))).digest('hex')]));
let server,browser,page,phase='normal',revision=1,value=23,holdState=false;
const pending=[];
const intCbor=n=>Buffer.from(n<24?[n]:n<256?[24,n]:[25,n>>8,n&255]).toString('base64url');
// SHA256 of the canonical BBP/2 manifest below, including the GNSS endpoint.
const fingerprint='3bac3cd66508c58386577665d6ec808427bc1052be1c0b4534d57b291fe95fac';
const manifest=id=>({logicalDeviceId:id,tenantId:'synthetic-tenant',revision:1,fingerprint:fingerprint,
 fields:[{id:1,key:'pm25',kind:0,type:1,access:1,constraints:{unit:'µg/m³'}},
 {id:2,key:'temperature',kind:0,type:1,access:1,constraints:{unit:'°C'}},
 {id:3,key:'position',kind:0,type:7,access:1,constraints:{maxLength:8},telemetryMinimumIntervalMs:1000}],updatedAt:1000});
const state=(id,index)=>{const pm=index===0?value:index===1?40:20,temp=index===0?10:index===1?30:20;
 return {logicalDeviceId:id,tenantId:'synthetic-tenant',manifestFingerprint:fingerprint,revision,
 values:{pm25:{type:1,cbor:intCbor(pm),value:pm},temperature:{type:1,cbor:intCbor(temp),value:temp}},updatedAt:1000+revision};};
const point=(index,offset=0)=>({longitude:1+offset+(index===2?.03:0),latitude:1+offset+(index===2?.02:0)});
async function verifyLegacy(origin){
 const visible=selector=>page.waitForSelector(selector,{visible:true});
 const tap=async selector=>{
   await visible(selector);
   await page.$eval(selector,element=>element.scrollIntoView({block:'center'}));
   // Ionic entry transitions can still intercept a touch after the first
   // response. Require a hittable center before one physical tap.
   await page.waitForFunction(target=>{
     const button=document.querySelector(target);
     if(!button || button.disabled)return false;
     const rect=button.getBoundingClientRect();
     const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
     return hit===button || button.contains(hit);
   },{},selector).catch(async error=>{
     report.blockedTap=await page.$eval(selector,button=>{
       const rect=button.getBoundingClientRect(), x=rect.left+rect.width/2, y=rect.top+rect.height/2;
       return {x,y,width:innerWidth,height:innerHeight,stack:document.elementsFromPoint(x,y).slice(0,8).map(el=>el.tagName+'.'+el.className)};
     });
     throw error;
   });
   await page.tap(selector);
 };
 const entry='ion-button[title="地理视图"]';
 await page.goto(origin+'/home/device',{waitUntil:'domcontentloaded'});
 await tap(entry);
 await visible('app-gis .blinker-device-cluster');
 const picker='app-gis .gis-device-picker select';
 await visible(picker);
 await page.select(picker,ids[0]);
 const text=expected=>page.waitForFunction(value=>document.querySelector('.gis-device-metric strong')?.textContent?.trim()===value,{},expected);
 await text('23 µg/m³');
 await tap('.gis-heatmap-toggle');
 await visible('app-gis canvas.heatmap-canvas');
 report.checks.touchNavigationAndHeat=true;
 revision=2;value=24;
 await tap('.gis-refresh');await text('24 µg/m³');
 await visible('app-gis canvas.heatmap-canvas');
 report.mobile=await page.evaluate(()=>{
   const root=document.querySelector('app-gis');
   const [label,reading,source]=[...root.querySelectorAll('.gis-device-metric > *')].map(el=>el.getBoundingClientRect());
   return {width:innerWidth,scrollWidth:root.scrollWidth,canvases:root.querySelectorAll('canvas.heatmap-canvas').length,
     labelGap:reading.left-label.right,sourceGap:source.left-reading.right,
     geolocationRequests:window.__gisGeolocationRequests};
 });
 assert.ok(report.mobile.labelGap>=6 && report.mobile.sourceGap>=6,'reading must not run into its label or source');
 assert.equal(report.mobile.canvases,1);
 assert.equal(report.mobile.geolocationRequests,0);
 assert.ok(report.mobile.scrollWidth<=report.mobile.width);
 assert.equal(report.unexpectedExternalAttempts,0);assert.deepEqual(report.consoleErrors,[]);
 assert.ok(report.requests.every(r=>r.method==='GET'||r.method==='OPTIONS'));
 report.checks.refreshAndSingleCanvas=true;
 if(captureVisuals)await page.screenshot({path:path.join(evidence,'gis-legacy80.png')});
 report.passed=true;
}

async function run(){
 assert.ok(fs.existsSync(path.join(build,'index.html')),'build local application first');
 server=http.createServer((req,res)=>{const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  let target=path.resolve(build,'.'+pathname);if(!target.startsWith(build+path.sep)||!fs.existsSync(target)||fs.statSync(target).isDirectory())target=path.join(build,'index.html');
  const mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2'};
  res.writeHead(200,{'Content-Type':mime[path.extname(target)]||'application/octet-stream','Cache-Control':'no-store'});res.end(fs.readFileSync(target));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const args=['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
 if(legacy){
   const runtime=require(process.env.WEBVIEW80_RUNTIME_CHECK).assertRuntime();
   browser=await require(process.env.WEBVIEW80_DRIVER).launch({executablePath:runtime.executable,headless:true,args});
   report.browser=await browser.version();assert.match(report.browser,/^HeadlessChrome\/80\./);
   page=await browser.newPage();
   await page.setViewport({width:360,height:720,isMobile:true,hasTouch:true});
   await page.setRequestInterception(true);
   await page.evaluateOnNewDocument(()=>{window.WebSocket=class {constructor(){throw new Error('No network transport in fixture');}};});
 }else{
   const {chromium}=require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
   const executablePath=process.env.WIDGET_BROWSER_EXECUTABLE;
   if(executablePath)assert.ok(path.isAbsolute(executablePath),'Browser executable path must be absolute');
   browser=await chromium.launch({headless:true,args,...(executablePath?{executablePath}:{})});
   page=await browser.newPage({viewport:{width:414,height:896},serviceWorkers:'block'});
 }
 const context=legacy?null:page.context();
 page.setDefaultTimeout(12000);
 page.on('pageerror',error=>report.consoleErrors.push(error.message));
 if(context)await context.routeWebSocket('**/*',route=>route.close({code:1000,reason:'local synthetic read fixture'}));
 const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=256;const x=c.getContext('2d');
  x.fillStyle='#edf1ef';x.fillRect(0,0,256,256);x.fillStyle='#91a59a';x.font='12px sans-serif';x.fillText('本地合成瓦片',80,130);return c.toDataURL('image/png').split(',')[1];}),'base64');
 const initialize=()=>{
  localStorage.setItem('service-region','Development');
  sessionStorage.setItem('blinker-dev-web-session',JSON.stringify({uuid:'synthetic-owner',accessToken:'fixture-access-only',refreshToken:'fixture-refresh-only',tokenType:'Bearer'}));
  const native=navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
  window.__gisGeolocationRequests=0;
  navigator.geolocation.getCurrentPosition=(...args)=>{window.__gisGeolocationRequests++;return native(...args);};
 };
 const handle=async route=>{
  const req=route.request(),u=new URL(req.url()),p=u.pathname;
  const json=async(data,status=200)=>{try{await route.fulfill({status,headers:{'Content-Type':'application/json','Cache-Control':'private, no-store','Access-Control-Allow-Origin':origin},
    body:JSON.stringify({status,data})});}catch(error){if(!/cancel|closed|handled|not found/i.test(error.message))throw error;}};
  if(u.hostname==='www.google.com'&&p==='/maps/search/'){
   report.externalNavigationCaptured++;return route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><title>本地合成导航捕获</title><p>未向地图供应商请求</p>'});}
  if(p.startsWith('/api/')){
   report.requests.push({method:req.method(),path:p});
   if(req.method()!=='GET')return json({},503);
   if(p==='/api/v1/auth/me')return json({id:'synthetic-owner',nickname:'本地合成 QA',email:'gis@local.test',phone:null,avatar:null,
    subscription_plan:null,permissions:[],rbac_permissions:[],entitlements:{'iot.devices':3,'iot.dedicated_broker':false}});
   if(p==='/api/v2/devices')return phase==='failure'?json({},503):json({devices:phase==='empty'?[]:devices});
   if(p==='/api/v2/maps/config')return json(phase==='disabled'?{enabled:false}:config);
   if(p.startsWith('/api/v2/maps/tiles/'))return route.fulfill({status:200,headers:{'Content-Type':'image/png','Cache-Control':'private, no-store'},body:png});
   if(p==='/api/v2/shares/received')return json({devices:[]});
   const id=decodeURIComponent(p.match(/^\/api\/v2\/devices\/([^/]+)/)?.[1]||''),index=ids.indexOf(id);
   if(index>=0&&p.endsWith('/manifest'))return json(manifest(id));
   if(index>=0&&p.endsWith('/state')){const captured=state(id,index);if(holdState&&index===0)await new Promise(resolve=>pending.push(resolve));return json(captured);}
   if(index>=0&&p.endsWith('/location/latest')){const q=point(index,.1);return json({logicalDeviceId:id,capability:{codec:'device-gnss-v1',endpointId:3,manifestFingerprint:fingerprint},
    source:'device-gnss',coordinateSystem:'WGS84',sample:{longitudeE7:Math.round(q.longitude*1e7),latitudeE7:Math.round(q.latitude*1e7),
     horizontalAccuracyCm:100,capturedAtUtcMillis:null,timeQuality:0,ageMillisAtReceipt:0,receivedAt:1000},ageMillis:0,fresh:true});}
   if(index>=0&&p.endsWith('/location'))return json({logicalDeviceId:id,revision:1,location:{...point(index),source:'manual',coordinateSystem:'WGS84'},updatedAt:1000});
   return json({devices:[],regions:[],revision:0});
  }
  if(u.origin===origin)return route.continue();
  report.unexpectedExternalAttempts++;return route.abort();
 };
 if(legacy){
   await page.evaluateOnNewDocument(initialize);
   page.on('request',req=>{
     const cors={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Credentials':'true',
       'Access-Control-Allow-Methods':'GET,OPTIONS','Access-Control-Allow-Headers':req.headers()['access-control-request-headers']||'authorization'};
     if(req.method()==='OPTIONS')return req.respond({status:204,headers:cors});
     handle({request:()=>req,abort:()=>req.abort(),continue:()=>req.continue(),
       fulfill:r=>req.respond({...r,headers:{...r.headers,...cors}})}).catch(err=>{
       if(!/cancel|closed|handled|not found/i.test(err.message))report.consoleErrors.push(err.message);
     });
   });
   return verifyLegacy(origin);
 }
 await context.addInitScript(initialize);
 await context.route('**/*',handle);
 await page.goto(origin+'/home/device',{waitUntil:'domcontentloaded'});
 const entry=page.getByRole('link',{name:'地理视图',exact:true});
 await entry.waitFor();
 assert.equal(await entry.getAttribute('href'),'/view/gis');
 // The visible icon is slotted under the Ionic host, outside the shadow anchor.
 await page.locator('ion-button[title="地理视图"]').click();
 await page.waitForURL('**/view/gis');
 await page.locator('app-gis .blinker-device-cluster').waitFor();
 assert.equal(await page.evaluate(()=>window.__gisGeolocationRequests),0);
 report.checks.normalNavigationAndNoAutoPhoneLocation=true;
 await page.evaluate(()=>{const label=document.createElement('div');label.id='gis-fixture-label';label.textContent='本地合成验收 · 无真实设备或供应商数据';
  label.style.cssText='position:fixed;bottom:0;left:0;right:0;z-index:99999;background:#1b292f;color:white;padding:7px;text-align:center;font:12px sans-serif;pointer-events:none';document.body.append(label);});
 async function selectFirst(){
  const cluster=page.locator('app-gis .blinker-device-cluster').first();
  if(await cluster.count()){await cluster.click();await page.waitForTimeout(350);
   if(await page.locator('app-gis .blinker-device-cluster').count()){await page.locator('app-gis .blinker-device-cluster').first().click();await page.waitForTimeout(150);}}
  await page.locator('app-gis .blinker-location-pin').filter({has:page.locator('span')}).first().waitFor();
  const first=page.locator('app-gis .blinker-location-pin[title="'+names[0]+'"]');
  await first.click();
  await page.locator('#gis-selected-device').filter({hasText:names[0]}).waitFor();
 }
 await selectFirst();report.checks.matureClusterExpandAndDeviceSelection=true;
 await page.locator('.gis-device-metric strong').filter({hasText:'23 µg/m³'}).waitFor();
 await page.locator('.gis-heatmap-toggle').click();
 await page.locator('app-gis canvas.heatmap-canvas').waitFor();
 assert.ok(await page.locator('app-gis .blinker-location-pin').count()>=2);
 assert.equal(await page.locator('app-gis canvas.heatmap-canvas').evaluate(el=>getComputedStyle(el).pointerEvents),'none');
 await page.locator('app-gis .blinker-location-pin[title="'+names[1]+'"]').click();
 await page.locator('#gis-selected-device').filter({hasText:names[1]}).waitFor();
 await page.locator('app-gis .blinker-location-pin[title="'+names[0]+'"]').click();
 report.checks.heatmapAndSelectableClustersCoexist=true;
 const beforeReads=report.requests.filter(r=>r.path.endsWith('/state')).length;
 revision=2;value=24;await page.locator('.gis-refresh').click();
 await page.locator('.gis-device-metric strong').filter({hasText:'24 µg/m³'}).waitFor();
 assert.ok(report.requests.filter(r=>r.path.endsWith('/state')).length>beforeReads);
 report.checks.publicManifestStateRefreshNewValue=true;
 const cdp=await context.newCDPSession(page);
 const target=await cdp.send('Target.getTargetInfo');
 await cdp.send('Browser.setPermission',{permission:{name:'geolocation'},setting:'denied',origin,browserContextId:target.targetInfo.browserContextId});
 await page.locator('.gis-phone-location').click();await page.locator('.gis-focus-map').waitFor();
 await page.locator('.gis-focus-map').click();
 assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('map-canvas')),true);
 assert.equal(await page.locator('app-gis .blinker-phone-pin').count(),0);
 report.checks.phoneDenialManualPath=true;
 await context.grantPermissions(['geolocation'],{origin});await context.setGeolocation({latitude:1,longitude:1,accuracy:10});
 await page.locator('.gis-phone-location').click();await page.locator('app-gis .blinker-phone-pin').waitFor();
 assert.equal(await page.evaluate(()=>window.__gisGeolocationRequests),2);
 report.checks.explicitSyntheticPhonePreviewOnly=true;
 await selectFirst();
 const geometry=()=>page.evaluate(()=>{const root=document.querySelector('app-gis');return {width:innerWidth,scrollWidth:root.scrollWidth,
  selected:root.querySelector('.selected-device')?.getBoundingClientRect().toJSON(),map:root.querySelector('.map-area').getBoundingClientRect().toJSON(),
  controls:[...root.querySelectorAll('button,select')].map(el=>({text:el.textContent.trim(),rect:el.getBoundingClientRect().toJSON()}))};});
 report.mobile=await geometry();assert.ok(report.mobile.scrollWidth<=414);
 if(captureVisuals){report.screenshots.push(path.join(evidence,'gis-parity-mobile.png'));await page.screenshot({path:report.screenshots.at(-1)});}
 await page.setViewportSize({width:1024,height:768});await page.waitForTimeout(250);
 report.desktop=await geometry();
 if(captureVisuals){report.screenshots.push(path.join(evidence,'gis-parity-desktop.png'));await page.screenshot({path:report.screenshots.at(-1)});}
 await page.locator('.gis-device-navigation').click();
 const popupEvent=context.waitForEvent('page');
 await page.getByRole('button',{name:'Google 地图网页版',exact:true}).click();
 const popup=await popupEvent;await popup.waitForLoadState('domcontentloaded');
 assert.equal(await popup.title(),'本地合成导航捕获');await popup.close();
 assert.equal(report.externalNavigationCaptured,1);report.checks.explicitNavigationUrlCapturedNoProviderRequest=true;
 await page.locator('.gis-device-details').click();await page.waitForURL('**/device/'+ids[0]);
 report.checks.normalDeviceDetailsRoute=true;
 await page.goBack();await page.locator('app-gis .blinker-device-cluster').waitFor();await selectFirst();
 await page.locator('.gis-device-location').click();await page.waitForURL('**/device-manager/'+ids[0]+'/location');
 report.checks.existingManualDeviceLocationRoute=true;
 await page.goBack();await page.locator('app-gis .blinker-device-cluster').waitFor();await selectFirst();
 const live=page.locator('app-gis:visible');
 assert.equal(await live.count(),1);
 assert.equal(await live.locator('.leaflet-container').count(),1);
 assert.equal(await live.locator('canvas.heatmap-canvas').count(),1);
 report.checks.singleMapOnCachedReturn=true;
 // A disabled tile provider must not trap a user on an empty canvas.
 phase='disabled';
 await live.locator('.gis-device-details').click();
 await page.waitForURL('**/device/'+ids[0]);
 await page.goBack();
 await live.getByText('地图服务暂不可用',{exact:true}).waitFor();
 const gnss=page.waitForResponse(response=>response.url().endsWith('/devices/'+ids[1]+'/location/latest'));
 await page.getByRole('button',{name:'设备定位',exact:true}).click();
 assert.equal((await gnss).status(),200);
 await live.locator('.gis-device-picker select').selectOption(ids[1]);
 await live.locator('#gis-selected-device').filter({hasText:names[1]}).waitFor();
 assert.equal(await live.locator('.gis-device-metric strong').innerText(),'40 µg/m³');
 assert.equal(await live.locator('.gis-device-details').isEnabled(),true);
 // Leaflet leaves the host's CSS class in place after map.remove().
 assert.equal(await live.locator('.leaflet-map-pane, .leaflet-tile, canvas.heatmap-canvas, .blinker-location-pin').count(),0);
 const preview=live.locator('.coordinate-preview');
 await page.setViewportSize({width:320,height:685});
 await preview.getByText('所选设备 · 坐标预览',{exact:true}).waitFor();
 assert.ok((await preview.getByRole('status').innerText()).includes('地图服务暂不可用'));
 assert.deepEqual(await preview.locator('dd').allTextContents(),['1.1°','1.1°']);
 assert.equal(await preview.locator('.coordinate-pin').isVisible(),true);
 assert.equal(await preview.getByRole('button',{name:'重试底图'}).isEnabled(),true);
 assert.equal(await page.evaluate(()=>window.__gisGeolocationRequests),2);
 await live.locator('.gis-device-picker select').selectOption(ids[2]);
 await live.locator('#gis-selected-device').filter({hasText:names[2]}).waitFor();
 assert.deepEqual(await preview.locator('dd').allTextContents(),['1.13°','1.12°']);
 await preview.scrollIntoViewIfNeeded();
 const fits=await preview.evaluate(panel=>{
   const box=panel.getBoundingClientRect();
   return box.left>=-1 && box.right<=innerWidth+1 && panel.scrollWidth<=panel.clientWidth+1
     && [...panel.querySelectorAll('dd,button,.coordinate-pin')].every(child=>{
       const rect=child.getBoundingClientRect();
       return rect.width>0 && rect.height>0 && rect.top>=box.top-1 && rect.bottom<=box.bottom+1
         && rect.left>=box.left-1 && rect.right<=box.right+1;
     });
 });
 assert.ok(fits,'the coordinate pair, pin and retry button must fit the narrow preview');
 report.checks.coordinatePreviewFits320=true;
 if(captureVisuals){
   report.screenshots.push(path.join(evidence,'gis-no-tiles-320.png'));
   await page.screenshot({path:report.screenshots.at(-1)});
 }
 await live.locator('.gis-device-picker select').selectOption('');
 await live.locator('.map-message').waitFor();
 assert.equal(await preview.count(),0);
 report.checks.deviceGnssPickerWithoutTiles=true;
 report.checks.previewTracksDeviceWithoutPhoneLocation=true;
 await page.setViewportSize({width:1024,height:768});
 phase='normal';
 await live.getByRole('button',{name:'安装位置',exact:true}).click();
 await live.locator('.map-message button').click();
 await live.locator('.blinker-device-cluster').first().waitFor();
 holdState=true;await page.locator('.gis-refresh').click();
 await page.waitForFunction(()=>!document.querySelector('app-gis canvas.heatmap-canvas'));
 for(let i=0;i<100&&!pending.length;i++)await page.waitForTimeout(20);
 assert.ok(pending.length,'normal public state GET is pending');
 await page.evaluate(()=>{localStorage.setItem('service-region','Global');window.dispatchEvent(new StorageEvent('storage',{key:'service-region'}));});
 await page.getByText('登录或服务区域已变更，请重新加载设备位置。',{exact:true}).waitFor();
 holdState=false;pending.splice(0).forEach(resolve=>resolve());await page.waitForTimeout(100);
 assert.equal(await page.locator('app-gis .selected-device').count(),0);
 assert.equal(await page.locator('app-gis canvas.heatmap-canvas').count(),0);
 report.checks.latePublicReadAfterRegionSwitchDiscarded=true;
 await page.evaluate(()=>{localStorage.setItem('service-region','Development');window.dispatchEvent(new StorageEvent('storage',{key:'service-region'}));});
 phase='empty';await page.locator('.gis-refresh').click();await page.getByText('暂无已设置安装位置的设备。',{exact:true}).waitFor();
 assert.equal(await page.locator('app-gis .blinker-location-pin').count(),0);report.checks.emptyClearsSelectionMarkersAndHeat=true;
 phase='failure';await page.locator('.gis-refresh').click();await page.getByText('无法加载设备位置，请重试。',{exact:true}).waitFor();
 assert.equal(await page.locator('app-gis canvas.heatmap-canvas').count(),0);report.checks.ownerReadFailureClears=true;
 assert.equal(report.requests.filter(r=>/\/location(?:\/lease)?$/.test(r.path)&&r.method!=='GET').length,0);
 assert.equal(report.unexpectedExternalAttempts,0);assert.deepEqual(report.consoleErrors,[]);
 report.checks.noPositionWritesOrDeviceLease=true;report.passed=true;
}
run().catch(error=>{report.error={name:error.name,message:error.message,stack:error.stack};process.exitCode=1;})
.finally(async()=>{
  if(!report.passed&&page&&!page.isClosed()){
   report.failedPage={url:page.url(),body:await page.evaluate(()=>document.body?.innerText?.slice(0,1500)).catch(()=>null)};
   report.failureScreenshot=path.join(evidence,legacy?'gis-legacy80-failure.png':'gis-parity-failure.png');
   await page.screenshot({path:report.failureScreenshot}).catch(()=>{});}
 holdState=false;pending.splice(0).forEach(resolve=>resolve());
 await browser?.close();report.browserClosed=true;
 if(server)await new Promise(resolve=>server.close(resolve));report.serverClosed=!server?.listening;
 report.finishedAt=new Date().toISOString();fs.writeFileSync(resultFile,JSON.stringify(report,null,2)+'\n');
 process.stdout.write(JSON.stringify({passed:report.passed,checks:report.checks,error:report.error?.message,report:resultFile})+'\n');
});
