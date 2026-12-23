import {describe,it,expect} from 'vitest';
import {encodeCanonicalArray as a,encodeCanonicalUnsigned as u,encodeCanonicalByteString as b,encodeCanonicalTextString as t,encodeCanonicalMap as m} from '../../protocol/device-v2/codec';
import {decodeTypedAdminTaskGrant,inspectAdminTaskIntent,AdminTaskIntent} from './admin-task-typed-grant';
import {encodeDirectAppHelloBody,decodeDirectDeviceHelloBody,DIRECT_ADMIN_TASK_FEATURES} from '../../protocol/device-v2/direct-hello';
const bytes=(n:number,v=1)=>new Uint8Array(n).fill(v), nil=Uint8Array.of(0xf6), bool=(v:boolean)=>Uint8Array.of(v?0xf5:0xf4);
const authority={deviceInstanceId:bytes(16),taskScope:bytes(16,2),rootDigest:bytes(32,3)},req=bytes(16,4),nonce=bytes(16,5),digest=bytes(32,6);
const challenge=a([u(1),b(authority.deviceInstanceId),b(authority.taskScope),b(authority.rootDigest),b(nonce),b(req),b(digest)]);
const def=a([u(0),u(0),u(1000),u(0),u(0),u(0),bool(false),t('power'),u(0),bool(false)]);
const grant=(tag:number,floor=0,key=0xffffffff,version=2)=>a([u(version),b(authority.deviceInstanceId),b(authority.taskScope),b(nonce),b(req),b(digest),u(tag),u(floor),u(key),u(1),b(bytes(64,0))]);
function intent(tag:number):AdminTaskIntent {
 let operation:AdminTaskIntent['operation'],prepare:Uint8Array;
 if(tag<3){operation=0;prepare=a([u(1),b(req),b(authority.deviceInstanceId),b(authority.taskScope),b(tag===1?bytes(0):bytes(32,9)),b(authority.rootDigest)]);}
 else if(tag<8){operation=1;const kind=tag-3;prepare=a([u(1),b(req),u(10),u(kind),u(kind===0?0:1),bool(false),kind<2?def:nil]);}
 else if(tag<=12){operation=2;const index=tag===8||tag===10?0xffffffff:0;
 prepare=a([u(1),b(req),u(tag===9?10:0),u(index),...(tag===10?[b(bytes(0))]:tag===11?[b(bytes(32,8))]:tag===12?[b(bytes(0)),u(1)]:[])]);}
 else {operation=tag===13?7:8;prepare=a([u(1),b(req),b(authority.deviceInstanceId),b(authority.taskScope),b(authority.rootDigest)]);}
 return {operation,prepare,authority};
}
describe('typed task grant local intent boundary (not a signature verifier)',()=>{
 for(let tag=1;tag<=14;tag++)it(`derives exact tag ${tag} from Prepare`,()=>{
  const v=intent(tag);expect(inspectAdminTaskIntent(v).tag).toBe(tag);
  expect(decodeTypedAdminTaskGrant(grant(tag,tag>=3&&tag<=7?10:0),v,challenge).tag).toBe(tag);
  expect(()=>decodeTypedAdminTaskGrant(grant(tag===14?1:tag+1),v,challenge)).toThrow();
 });
 it('accepts the actual 182 byte maximal uint32 floor/key wire only with sufficient private revision',()=>{
  const v=intent(3);v.prepare=a([u(1),b(req),u(0xffffffff),u(0),u(0),bool(false),def]);
  expect(grant(3,0xffffffff).length).toBe(182);expect(grant(8).length).toBe(178);
  expect(decodeTypedAdminTaskGrant(grant(3,0xffffffff),v,challenge).replayFloor).toBe(0xffffffff);
  expect(()=>decodeTypedAdminTaskGrant(grant(3,11),intent(3),challenge)).toThrow();
 });
 it('rejects nonmutation floor, v1 downgrade, zero key, extra bytes and binding mismatch',()=>{
  for(const g of [grant(8,1),grant(8,0,1,1),grant(8,0,0),new Uint8Array([...grant(8),0])])expect(()=>decodeTypedAdminTaskGrant(g,intent(8),challenge)).toThrow();
  const wrong=challenge.slice();wrong[4]^=1;expect(()=>decodeTypedAdminTaskGrant(grant(8),intent(8),wrong)).toThrow();
 });
 it('preserves legacy hello bytes and strictly requires all 25/27/28 on the opt-in response',()=>{
  expect(encodeDirectAppHelloBody('controller')).toEqual(m([[0,u(1)],[1,a([u(2)])],[2,u(0x2ae3)],[3,u(512)],[4,u(512)],[8,a([u(2)])],[9,u(4)]]));
  const response=(features:number)=>m([[0,u(0)],[1,a([u(2)])],[2,u(0x22e3|features)],[3,u(512)],[4,u(512)],[8,a([u(2)])],[9,u(4)]]);
  for(const bits of [0,1<<25,(1<<25)|(1<<27),(1<<25)|(1<<28)])expect(()=>decodeDirectDeviceHelloBody(response(bits),'controller',true)).toThrow();
  expect(decodeDirectDeviceHelloBody(response(DIRECT_ADMIN_TASK_FEATURES),'controller',true).features&DIRECT_ADMIN_TASK_FEATURES).toBe(DIRECT_ADMIN_TASK_FEATURES);
  expect(()=>decodeDirectDeviceHelloBody(response(DIRECT_ADMIN_TASK_FEATURES),'controller')).toThrow();
 });
});
