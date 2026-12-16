// Test-only Angular JIT. The BLE and cloud streams are synthetic; the card
// and DeviceUiPort.watchConnectivity are the production implementations.
import '../src/polyfills.webview80';
import '@angular/compiler';
import { ChangeDetectorRef, Component, DestroyRef, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { BehaviorSubject, Subject, combineLatest, map } from 'rxjs';
import { Deviceblock } from '../src/app/home/components/deviceblock/deviceblock';
import { BDeviceImgComponent } from '../src/app/core/components/b-device-img/b-device-img.component';
import { DeviceUiPort } from '../src/app/core/device-v2/device-ui.port';

const active = new BehaviorSubject(true);
const nearby = new BehaviorSubject(false), alias = new BehaviorSubject(false);
const connection = new BehaviorSubject('idle'), adapter = new BehaviorSubject(true);
const local = new BehaviorSubject(false), changed = new Subject<void>();
const session = new BehaviorSubject('ready');
const state = new BehaviorSubject({ manifestAccepted:true, stateFresh:true, endpoints:[] });
const device = {
  deviceName:'fixture', cloudEnabled:true, deviceType:'diy', gatewayRouted:false,
  name:'客厅', data:{ cloudReachable:true }, subject:new Subject(), config:{ mode:'bbp2', isShared:false },
};
let canBle = true;
const ble = {
  connectionSnapshot:()=>connection.value, nearbySnapshot:()=>nearby.value,
  watchConnection:()=>connection, watchNearby:()=>nearby, watchNearbyAlias:()=>alias,
  watchAdapterEnabled:()=>adapter, hasActiveCredential:async()=>canBle, watchCredentialChanges:()=>changed,
};
const ui = new DeviceUiPort({state:session} as any, ble as any, { run:fn=>fn() } as any,
  {active} as any, { getDevice:()=>device, sessionEpoch:1, authDataChanged:new Subject() } as any);
const view = {
  watchState:()=>state, appActive:ui.appActive,
  // An explicit LAN selection fixture exercises the card's LAN branch only.
  watchConnectivity:(id:string)=>combineLatest([ui.watchConnectivity(id),local]).pipe(
    map(([c,lan])=> lan ? {...c,activeTransport:'lan'} : c)),
};
Object.defineProperty(Deviceblock,'ɵfac',{value:()=> new Deviceblock(view as any,inject(ChangeDetectorRef),inject(DestroyRef))});
Object.defineProperty(BDeviceImgComponent,'ɵfac',{value:()=>new BDeviceImgComponent({
  loader:new BehaviorSubject(true),resolveDeviceImage:()=>({light:'devices/home-living/unknown-device-light.webp'}),
} as any,{} as any,inject(ChangeDetectorRef),inject(DestroyRef))});

@Component({ selector:'fixture-root', imports:[Deviceblock],
  template:'<deviceblock [device]="device" />' })
class Root { device = device; }

void bootstrapApplication(Root).then(()=>{
  (window as any).reportConnectivity = (s:any)=>{
    device.name = s.name ?? '客厅';
    device.data.cloudReachable = s.cloudReachable ?? true;
    canBle = s.access ?? true;
    local.next(s.lan ?? false);
    active.next(s.active ?? true);
    nearby.next(!!s.nearby);
    alias.next(!!s.alias);
    adapter.next(s.adapter ?? true);
    session.next(s.cloudState ?? 'ready');
    changed.next();
    connection.next(s.ble ?? 'scanning');
    state.next({...state.value,stateFresh:s.fresh ?? true});
    device.subject.next({key:'display'});
  };
});
