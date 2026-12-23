// Run from the App root against the library's network_maintenance_exchange host fixture.
// Only the fixture's simulated transport is used. No Android device or serial link.
const {buildSync} = require('esbuild');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {once} = require('node:events');
const assert = require('node:assert/strict');
const path = require('node:path');
const fixture = process.argv[2];
assert.ok(fixture && path.isAbsolute(fixture), 'Pass the absolute path to the host fixture');
const result = buildSync({stdin: {contents: `
  export {exchangeProvisioningMode} from './src/app/core/device-v2/ble-direct/network-maintenance';
  export {BleDirectCrypto} from './src/app/core/device-v2/ble-direct/crypto';
  export {queryOnProvisioningTransport} from './src/app/core/device-v2/provisioning/wifiprov-switch-query';
  export {provisioningKey} from './src/app/core/device-v2/ble-direct/provisioning-journal';
  export {encodeFrame,decodeFrame} from './src/app/core/protocol/device-v2/codec';
  export {Bbp2MessageKind} from './src/app/core/protocol/device-v2/types';
`, resolveDir: process.cwd(), loader: 'ts'}, bundle:true, write:false, platform:'node', format:'cjs'});
const mod = {exports:{}};
new Function('module','exports','require',result.outputFiles[0].text)(mod, mod.exports, require);
const {exchangeProvisioningMode, BleDirectCrypto, encodeFrame, decodeFrame, Bbp2MessageKind} = mod.exports;
const kind = Bbp2MessageKind.NetworkMaintenance;
const crypto = new BleDirectCrypto(require('node:crypto').webcrypto);
const journalStorage = new Map();
globalThis.localStorage = {
  getItem:k=>journalStorage.get(k) ?? null,
  setItem:(k,v)=>journalStorage.set(k,v),
  removeItem:k=>journalStorage.delete(k),
};

async function exercise(mode, fault) {
  const processHandle = spawn(fixture,[mode],{windowsHide:true, stdio:['pipe','pipe','inherit']});
  const exited = once(processHandle,'exit');
  const stream = createInterface({input:processHandle.stdout})[Symbol.asyncIterator]();
  const line = async command => {
    if (command) processHandle.stdin.write(command+'\n');
    const next = await stream.next();
    assert.equal(next.done,false,'Host closed before result');
    return next.value;
  };
  const timer = setTimeout(()=>processHandle.kill(),12000);
  try {
    const ready = await line();
    assert.match(ready,/^READY [0-9a-f]{32}$/i);
    const admin = {state:'active',source:'enrollment',logicalDeviceId:'synthetic',accessEpoch:1,
      controllerId:new Uint8Array(16).fill(0x21),controllerSecret:new Uint8Array(32).fill(0x43),
      permissions:15,credentialVersion:1,deviceInstanceId:Uint8Array.from(Buffer.from(ready.slice(6),'hex'))};
    let framed = mode === 'direct', sequence = 40, journal, mutations = 0, proofs = 0, inject = true;
    const channel = async request => {
      if (request[1]===1 && request[2]===1) mutations++;
      if (request[1]===2) proofs++;
      const bytes = framed ? encodeFrame({kind,flags:1,sequence:++sequence,body:request}) : request;
      const hex = await line(Buffer.from(bytes).toString('hex'));
      assert.match(hex,/^(?:[a-f0-9]{2})+$/i);
      let body = Uint8Array.from(Buffer.from(hex,'hex'));
      if (framed) {
        const reply = decodeFrame(body);
        assert.deepEqual([reply.kind,reply.flags,reply.sequence],[kind,2,sequence]);
        body = reply.body;
      }
      if (inject && fault === 'bad-challenge' && body[1]===0x81) body[81]^=1;
      if (inject && fault === 'lost-result' && body[1]===0x82) throw Error('RESULT_LOST');
      if (inject && fault === 'bad-tag' && body[1]===0x82) body[116]^=1;
      return body;
    };
    const run = (target,prior) => {
      const deadline = Date.now()+5000;
      return exchangeProvisioningMode(admin,target,prior,crypto,channel,
        {check:()=>assert.ok(Date.now()<deadline),remaining:()=>deadline-Date.now()},op=>{journal=op;});
    };
    const base = framed ? 0 : 1;
    if (fault) {
      await assert.rejects(run('softap'),fault==='lost-result' ? /RESULT_LOST/ : /NETWORK_MAINTENANCE_INVALID/);
      assert.equal(mutations,1);
      inject=false;
    } else assert.equal(await run('softap'),'accepted');
    if (fault==='bad-challenge') {
      assert.equal(journal,undefined);
      assert.equal(proofs,0);
      assert.equal(await line('SETTLE'),framed?'STATE 2 0':'STATE 0 1');
    } else {
      assert.equal(proofs,1);
      assert.equal(journal.target,'softap');
      assert.equal(await line('SETTLE'),'STATE 1 '+(base+1));
      framed=false;
      const scope = {authority:'test', accountId:'test', sessionEpoch:1};
      const expected = {logicalDeviceId:admin.logicalDeviceId,credentialVersion:1,locator:'fixture'};
      const key = mod.exports.provisioningKey(scope,expected.logicalDeviceId);
      const read = async (bearer,instance) => {
        const copy = structuredClone(admin);
        const store = {captureScope:()=>()=>{},load:async()=>copy};
        return mod.exports.queryOnProvisioningTransport(scope,expected,bearer,store,
          new AbortController().signal,()=>{},()=>{},async()=>({deviceInstanceId:instance,accessEpoch:1,
            hasDeviceKey:true,hasAccessState:true,supportsAccessBootstrap:true}),channel);
      };
      assert.equal(await read('softap',admin.deviceInstanceId),'unavailable');
      localStorage.setItem(key, JSON.stringify({target:journal.target,id:[...journal.id],origin:[...journal.origin]}));
      assert.equal(await read('ble',admin.deviceInstanceId),'unavailable');
      assert.equal(await read('softap',new Uint8Array(16)),'unavailable');
      assert.equal(proofs,1);
      assert.equal(await read('softap',admin.deviceInstanceId),'ready');
      assert.equal(localStorage.getItem(key),null);
      assert.equal(mutations,1);
      assert.equal(await run('ble'),'accepted');
      assert.equal(await line('SETTLE'),'STATE 0 '+(base+2));
      assert.equal(await run('ble',journal),'ready');
      assert.equal(mutations,2);
    }
    assert.equal(await line('QUIT'),'DONE');
    assert.equal((await exited)[0],0);
    console.log(mode, fault || 'roundtrip', 'OK');
  } finally {
    clearTimeout(timer);
    if (processHandle.exitCode===null) processHandle.kill();
  }
}
(async()=>{
  for (const mode of ['native','direct']) {
    for (const fault of ['', 'bad-challenge', 'lost-result', 'bad-tag']) await exercise(mode,fault);
  }
})().catch(e=>{console.error(e); process.exitCode=1;});
