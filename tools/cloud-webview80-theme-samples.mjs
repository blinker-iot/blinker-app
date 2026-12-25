// Take the four migration preview pictures with the actual release components.
// The parent runner intercepts every request and provides an isolated profile.
// Run node tools/cloud-webview80-flow.mjs <cache> <development-browser-dir> --theme-screens.
// Angular development APIs are only used in this isolated tab for sample data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function captureMigrationThemes({ page, fixtures, device, manifest, panel, cache, origin, gateway, tap, result }) {
  const imports = '/api/v2/account/legacy-imports';
  const samples = [
    ['阳台花园','plant1'], ['客厅灯','ownbulb'], ['风扇','fan'], ['温湿度计','hygrothermograph'],
    ['智能插座','ownplug'], ['加湿器','humidifier'], ['鱼缸','fishtank'], ['卧室灯','ownlight'],
  ];
  const dashboard = [
    ...['水泵','补光','通风','加湿'].map((t0,i) => ({
      type: 'btn', key: 'sw'+i, x: i*2, y: 0, cols: 2, rows: 2, t0, lstyle: 1, mode: 1, bg: 0,
    })),
    ...['亮度','风速'].map((t0,i) => ({ type: 'ran', key: 'fan'+i, t0, min: 0, max: 100,
      val: [65,32][i], clr: '#159342', x: 0, y: 2+i, cols: 8, rows: 1, lstyle: 3, bg: 0 })),
    ...[['工作模式','自动','室内温度','24℃'],['空气湿度','53%','土壤湿度','62%'],
      ['光照度','826 lux','电池电压','3.7 V']].flatMap((line,i) => line.map((t0,j) => ({
        type: 'tex', key: 'label'+i+j, t0, size: 14, clr: '#222222', x: j*2, y: i+4, cols: 2, rows: 1,
      }))),
    { type: 'btn', key: 'refresh', ico: 'fad fa-sync', clr:'#959595', t0:'刷新', mode:0,
      x:6, y:7, cols:2, rows:2, lstyle:0, bg:0 },
  ];
  const layout = { format: 'layouter', data: { version:'2.0.0', dashboard,
    config: { headerStyle:'dark', background:{ img:'assets/img/bg/4.jpg', isFull:false } } } };
  const devices = [], items = [];
  const widgets = [
    ['水泵','sw0','tile',0,0,'plug','teal'],
    ['补光','sw1','tile',2,0,'bulb','orange'],
    ['通风','sw2','tile',4,0,'fan','blue'],
    ['加湿','sw3','tile',6,0,'water','blue'],
    ['室内温度','temperature','number',0,2,'thermo','orange'],
    ['空气湿度','humidity','ring',2,2,'water','blue'],
    ['亮度','fan0','ring',4,2,'sun','orange'],
    ['风速','fan1','ring',6,2,'fan','green'],
    ['颗粒物','pm25','number',0,4,'leaf','green'],
    ['电池电压','voltage','number',2,4,'bolt','purple'],
  ].map(([title, endpointKey, variant,x,y,icon,tone],i) => ({
    widgetId:'widget-'+i, type: variant === 'tile' ? 'switch' : 'value', title, endpointKey, variant,
    grid:{x,y,width:2,height:2}, options: { icon,tone },
  }));
  for (const [index,[name,image]] of samples.entries()) {
    const logicalDeviceId = device.logicalDeviceId.slice(0,-2) + (15+index);
    const record = { logicalDeviceId, sourceCollection:'diy_devices', sourceId:String(index+1).padStart(24,'0'),
      snapshot:{ displayName:name, deviceName:'sample-'+index, deviceType:'diy', disabled:false, issues:[],
        display:{image}, layout: {format:'layouter'} } };
    devices.push({ ...device, logicalDeviceId, name, cloudReachable:true, cloudLastSeenAt:Date.now(), updatedAt:10000-index });
    items.push(record);
    fixtures.set(imports+'/'+record.sourceCollection+'/'+record.sourceId, { ...record, snapshot:{ ...record.snapshot,layout } });
    const prefix = '/api/v2/devices/'+logicalDeviceId;
    fixtures.set(prefix+'/manifest', { ...manifest, logicalDeviceId });
    fixtures.set(prefix+'/console', { ...panel, logicalDeviceId, name, capabilities:{ ...panel.capabilities,canEditConsole:true,canCommand:true }, layout:{ ...panel.layout, widgets } });
    fixtures.set(prefix+'/ui-config', {revision:0});
  }
  fixtures.set('/api/v2/devices', {devices});
  fixtures.set(imports, {items,nextCursor:null});
  fixtures.set('/api/v2/shares/summary', {ownedSharedDeviceCount:0});
  const dir = fs.mkdtempSync(path.join(cache, 'migration-assets-'));
  result.themes = {dir};
  const shot = async key => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].filter(img=>img.offsetWidth).map(img=>img.decode().catch(()=>{})));
    });
    await sleep(850);
    assert.equal(await page.evaluate(() => location.origin), origin);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /fixture|@|synthetic-owner|sample-|device_/i);
    await page.screenshot({path:path.join(dir,key+'.png')});
  };
  await page.setViewport({width:360,height:720,isMobile:true,hasTouch:true,deviceScaleFactor:2});
  for (const classic of [true,false]) {
    const style = classic ? 'classic' : 'modern';
    result.step = style + ' sample home';
    await page.evaluate(({classic,gateway}) => {
      localStorage.setItem('blinker:home-card-style:1',classic ? 'classic' : 'modern');
      const scope = encodeURIComponent(gateway+'\0synthetic-owner')+':China';
      localStorage.setItem('blinker:theme-link:1:'+scope,classic ? 'legacy' : 'natural');
    },{classic,gateway});
    await page.goto(origin+'/home/device', {waitUntil:'domcontentloaded'});
    await page.waitForFunction(n => document.querySelectorAll('article.device-card').length === n &&
      document.body.innerText.includes('阳台花园'), {timeout:20000},samples.length);
    // Feed demo values through DeviceUiPort in this isolated Angular development
    // tab. Reconnect the real cards to the fixture observables before capture.
    await page.evaluate(({fingerprint,fanId}) => {
      if (!window.ng?.getComponent) throw new Error('Use a development build for theme samples.');
      const cards = [...document.querySelectorAll('deviceblock')].map(el => ng.getComponent(el));
      const port = cards[0].deviceUi;
      const stream = value => new (port.appActive.constructor)(subscriber => { subscriber.next(value); });
      const fields = [
        ['pm25', 16, 'µg/m³'], ['temperature', 24, '°C'], ['humidity', 53, '%'],
        ['sw0', true], ['sw1', true], ['sw2', false], ['sw3', false], ['fan0',65,'%'], ['fan1',32,'%'], ['voltage',3.7,'V'], ['power',true], ['电流',1.2,'A'],
      ].map(([key,value,unit],i) => ({id:i+1,key,unit,value,role:'property',readable:true,
        valueType: typeof value, notifies:true, writable:i>=3 && i!==9 && i!==11, manifestKind:0, manifestType:typeof value === 'boolean'?0:4,minimum:0,maximum:100}));
      port.watchConnection = () => stream('ready');
      port.watchConnectivity = () => stream({activeTransport:'cloud',bleState:'idle',cloudSessionState:'ready'});
      port.watchState = id => stream({manifestRevision:1, manifestAccepted:true, manifestFingerprint:fingerprint,
        stateRevision:1,stateFresh:true,endpoints:fields.map(field =>
          field.key === 'power' && id === fanId ? {...field,value:false} : field)});
      port.openConnection = (_id,signal) => ({ ready:Promise.resolve(),signal,closed:new Promise(()=>{}),close(){} });
      for (const [idx,card] of cards.entries()) {
        const source = card.device;
        source.data.cloudReachable = true;
        card.device = source;
        const key = ['temperature','power','power','humidity','电流','power','temperature','power'][idx];
        if (idx === 5) card.device.data.cloudReachable = false;
        card.bindings = [{ key, kind:0, type:key === 'power'?0:4, mode:key === 'power'?'toggle':'read' }];
        ng.applyChanges(card);
      }
    },{fingerprint:manifest.fingerprint,fanId:devices[2].logicalDeviceId});
    await shot(style+'-home');
    result.step = style + ' sample device';
    await tap('.device-card-item[data-id="'+device.logicalDeviceId+'"]');
    await page.waitForFunction(classic => document.querySelector(classic
      ? 'app-device .device-box app-original-board' : 'app-device app-page-layout-panel .cell')?.offsetWidth > 0,
      {timeout:14000},classic);
    await shot(style+'-device');
  }
}
