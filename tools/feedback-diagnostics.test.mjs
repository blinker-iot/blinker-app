import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash, webcrypto} from 'node:crypto';
import {Readable} from 'node:stream';
import ts from 'typescript';
import * as rx from 'rxjs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const require=createRequire(import.meta.url);
const { CODES, renderFeedbackDiagnosticSnapshot } = require('../src/app/sections/feedback/feedback-diagnostics-contract.js');

test('AI status codes and the private preview match the Rust gateway fixtures', () => {
  const snapshot = {
    schema:'app-feedback-diagnostics/2', capturedAt:'2026-11-27T00:00:00.000Z', appVersion:'3.0.87',
    appBuild:'2026110601', native:true, platform:'android', os:'Android', osVersion:'15',
    browser:'Chrome', browserMajor:130, language:'zh', route:'feedback', online:true, visibility:'visible',
    viewport:{ width:390, height:800, pixelRatio:3, screen:{ width:390, height:844, pixelWidth:1170,
      pixelHeight:2532, insetTop:47, insetRight:0, insetBottom:34, insetLeft:0 } },
    windowMinutes:15, maxEvents:100, truncated:false,
  };
  const entry = { sequence:1, at:'2026-11-26T23:45:00.000Z', kind:'ai', code:'AI_GENERATE_ACCESS_DENIED',
    route:'ai', endpoint:null, method:null, status:null, durationMs:null, errorName:null, asset:null, line:null, column:null };
  const digest = events => createHash('sha256').update(renderFeedbackDiagnosticSnapshot({ ...snapshot, events })).digest('hex');
  assert.equal(digest([entry]), '23ffaf286b7053aa6649bb25884c49feaae3fcb6400a50d1736fef0d50d8c7bf');
  const http = { ...entry, kind:'http', code:'HTTP_RESPONSE', route:'home', endpoint:'devices',
    method:'GET', status:200, durationMs:123 };
  assert.equal(digest([http, ...CODES.ai.map((code, i) => ({ ...entry, code, sequence:i + 2 }))]),
    'df32e06c2cebf8b3d295ecf8d8de20e664a305062fae814b08b4158ba5a2b011');
  for (const invalid of [{ route:'home' }, { code:'AI_CUSTOM_OTHER' }, { asset:'main.js' }, { status:200 }, { prompt:'private' }]) {
    assert.throws(() => digest([{ ...entry, ...invalid }]), /FEEDBACK_DIAGNOSTICS_INVALID/);
  }
});
// Keep the Node compatibility checks independent of the Rust loopback test.
// A standalone App worktree can use an existing checkout of the Node gateway.
const gateway = process.env.BLINKER_LEGACY_GATEWAY_SRC ||
  fileURLToPath(new URL('../../aily-blinker-services/services/gateway/src/', import.meta.url));
const {normalizeFeedback}=require(resolve(gateway, 'feedback-client.js'));
const {appendFeedbackDiagnostics,parseFeedbackBody}=require(resolve(gateway, 'feedback-diagnostics-upload.js'));
function fixture({fail=false,hang=false, gateway=false}={}) {
 const listeners={},sent=[];const cache={};
 const context=vm.createContext({setTimeout,clearTimeout,URL,TextEncoder,crypto:webcrypto,
 location:{origin:'https://private.invalid',href:'https://private.invalid/device/secret/settings?token=secret'},
 navigator:{userAgent:'Android 14 secret-token password location=123.456'},
 window:{addEventListener:(name,fn)=>listeners[name]=fn}});
 function load(file){if(cache[file])return cache[file];const module={exports:{}};
 const source=fs.readFileSync(file,'utf8');const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true}}).outputText;
 const require=name=>name==='@capacitor/app'?{App:{getInfo:()=>hang?new Promise(()=>{}):fail?Promise.reject(Error('secret')):Promise.resolve({version:'3.2.1-lab',id:'secret'})}}:
 name==='@capacitor/core'?{Capacitor:{isNativePlatform:()=>true}}:name==='@angular/core'?{Injectable:()=>x=>x}:
 name==='rxjs'?rx:name==='./feedback-diagnostics'?load('src/app/sections/feedback/feedback-diagnostics.ts'):
 name==='./feedback-diagnostics-contract.js'?load('src/app/sections/feedback/feedback-diagnostics-contract.js'):
 name.endsWith('api.config')?{API:{FEEDBACK:{SUBMIT:'/feedback/submit'}}}:{GatewayHttpError:class{},HttpErrorResponse:class{}};
 vm.runInContext('(function(require,module,exports){'+code+'})',context)(require,module,module.exports);return cache[file]=module.exports;}
 const diag=load('src/app/sections/feedback/feedback-diagnostics.ts');const {FeedbackService, FeedbackDiagnostics}=load('src/app/sections/feedback/feedback.service.ts');
 const service=new FeedbackService({post:(url,body)=>{
   const request={url,body}; sent.push(request);
   if (!gateway) return rx.of({status:201,data:{feedbackId:1}});
   // Only call the Gateway's real bounded reader, normalizer and receipt builder.
   // No network, account lookup, database writes, or issue creation.
   return rx.from((async () => {
     const stream=Readable.from([Buffer.from(JSON.stringify(body))]);
     const decoded=await parseFeedbackBody(stream,1024);
     request.parsed=appendFeedbackDiagnostics(decoded,normalizeFeedback(decoded));
     const {diagnostics}=request.parsed;
     return {status:201,data:{feedbackId:1,...(diagnostics?{diagnosticsAccepted:true,...diagnostics}:{})}};
   })());
 }}, new FeedbackDiagnostics());
 return {diag,service,sent,listeners};
}
test('actual feedback request includes only bounded sanitized diagnostics in the existing content contract',async()=>{
 const h=fixture();for(let i=0;i<30;i++)h.diag.recordFeedbackFailure(503);
 h.listeners.error({message:'secret'});h.listeners.unhandledrejection({reason:'password'});
 assert.equal((await h.service.newFeedback({title:'Report',content:'Original text',label:'bug'})).status,'complete');
 const body=h.sent[0].body;assert.equal(h.sent[0].url,'/feedback/submit');assert.ok(body.content.startsWith('Original text\n\n'));
 assert.equal(normalizeFeedback(body).content,body.content); // actual existing Gateway contract, no HTTP/DB/issue call
 const d=JSON.parse(body.content.split('[App diagnostics v1]\n')[1]);assert.equal(d.appVersion,'3.2.1');assert.equal(d.osVersion,'14');assert.equal(d.recentErrors.length,12);
 assert.equal(d.recentErrors.at(-1),'APP_UNHANDLED_REJECTION');assert.ok(body.content.length<1000);
 for(const value of ['secret','password','123.456','userAgent','accessToken'])assert.ok(!body.content.includes(value));
});
test('metadata rejection does not block or change original text submission',async()=>{
 const h=fixture({fail:true});await h.service.newFeedback({recordType:1,content:'Original text'});assert.equal(h.sent[0].body.content,'Original text');
});
test('metadata timeout remains bounded and text still submits once',async()=>{
 const h=fixture({hang:true});await h.service.newFeedback({title:'Report',content:'Original text'});assert.equal(h.sent.length,1);assert.ok(h.sent[0].body.content.startsWith('Original text'));
});

test('preview survives real Gateway parsing once and the app verifies the matching v2 receipt',async()=>{
 const h=fixture({gateway:true});
 for (let i=0;i<30;i++) h.diag.recordFeedbackHttpEvent({
   url:'https://secret.invalid/api/v2/devices/private-id/tasks?token=secret',method:'GET',status:503,durationMs:100,outcome:'error',
 });
 h.listeners.error({message:'password',filename:'https://external.invalid/main.js?token=secret',error:{name:'secret'}});
 const snapshot=await h.diag.collectFeedbackDiagnosticSnapshot();
 const preview=h.diag.renderFeedbackDiagnosticSnapshot(snapshot);
 h.listeners.offline();
 const result=await h.service.newFeedback({title:'Report',content:'原始文字',label:'bug'},{diagnosticsSnapshot:snapshot});
 assert.equal(result.diagnosticsStatus,'CONFIRMED');
 assert.equal(h.sent.length,1);
 const {body,parsed}=h.sent[0];
 assert.equal(body.content,'原始文字');
 assert.equal(body.diagnostics,preview);
 assert.equal(parsed.feedback.content,'原始文字\n\n'+preview);
 assert.deepEqual(parsed.diagnostics,{
   diagnosticsSha256:createHash('sha256').update(preview).digest('hex'),
   diagnosticsBytes:Buffer.byteLength(preview), diagnosticsEvents:snapshot.events.length,
 });
 assert.ok(preview.includes('"endpoint": "tasks"'));
 assert.ok(preview.includes('"route": "device-settings"'));
 assert.doesNotMatch(preview,/private|secret|password|invalid|123\.456|NETWORK_OFFLINE|https?:/i);
 for(const invalid of [{...body,content:parsed.feedback.content},{...body,diagnostics:preview+' '}]) {
   assert.throws(()=>appendFeedbackDiagnostics(invalid,normalizeFeedback(invalid)),/FEEDBACK_DIAGNOSTICS_INVALID/);
 }
});

test('opting out omits both legacy and new logs at the Gateway',async()=>{
 const h=fixture({gateway:true});
 h.listeners.offline();
 const result=await h.service.newFeedback({title:'Report',content:'Original text'},{diagnosticsSnapshot:null});
 assert.equal(result.diagnosticsStatus,'NOT_INCLUDED');
 assert.equal(h.sent.length,1);
 assert.equal(Object.hasOwn(h.sent[0].body,'diagnostics'),false);
 assert.equal(h.sent[0].parsed.diagnostics,null);
 assert.equal(h.sent[0].parsed.feedback.content,'Original text');
});
