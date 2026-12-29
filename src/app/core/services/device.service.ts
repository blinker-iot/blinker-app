import { DeviceConsoleService, cloudConsole, installConsole } from './device-console.service';
// 需修复 12.27

import { Injectable } from '@angular/core';
import { Platform } from '@ionic/angular/standalone';
// import { Zeroconf } from '@awesome-cordova-plugins/zeroconf/ngx';
// import { BLE } from '@awesome-cordova-plugins/ble/ngx';
import {
  transcoding,
  str2ab,
  Uint8Array2hex,
  isJson,
  isNumber,
  mac2name,
  isNewerVersion,
  deviceName2id
} from '../functions/func';
import { DataService } from './data.service';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { recentImageOnlyConfigs, rememberCatalogImage } from '../device-v2/device-catalog-cache';
import { wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';
import {
  DeviceUiEvent,
  DeviceUiPort,
  DeviceUiSnapshot,
} from '../device-v2/device-ui.port';
import { HttpClient } from '@angular/common/http';
import { API } from 'src/app/configs/api.config';
import { BlinkerBroker } from '../model/broker.model';
import { PermissionService } from './permission.service';
import { Subscription, Subject, timeout } from 'rxjs';
import { DebugService } from 'src/app/debug/debug.service';
import { BlinkerDevice, DEFAULT_INVENTORY_IMAGE } from '../model/device.model';
import { NativeService } from './native.service';
import { NoticeService } from './notice.service';
import { ToastService } from './toast.service';
import { DeviceSwitchWaiting } from './device-switch-waiting';
import mqtt from "mqtt";

const DEBUG_MODE = false

interface V2DeviceBinding {
  device: BlinkerDevice;
  subscriptions: Subscription;
  bridgedKeys: Set<string>;
  snapshot?: DeviceUiSnapshot;
}

@Injectable({
  providedIn: 'root'
})
export class DeviceService {

  private readonly switchWaiting = new DeviceSwitchWaiting();
  private readonly v2Bindings = new Map<string, V2DeviceBinding>();
  // The directory reuses config objects for unchanged cards, even when it
  // replaces their wrappers. A removal or account switch breaks that identity.
  private readonly configLoads = new WeakMap<BlinkerDevice['config'], {
    epoch: number; imageSaved: boolean; configEdited: boolean; pendingShare?: BlinkerDevice;
  }>();

  get uuid() {
    return this.dataService.auth.uuid
  }

  get token() {
    return this.dataService.auth.token
  }

  get brokerDataDict() {
    return this.dataService.brokers.dict
  }

  get brokerDataList() {
    if (typeof this.dataService.brokers != 'undefined')
      return this.dataService.brokers.list
    return []
  }

  get deviceDataDict() {
    return this.dataService.device.dict
  }

  get deviceDataList() {
    return this.dataService.device.list
  }

  // 单设备启动时，用于暂存该设备deviceName和获取设备对象
  oneDeviceName: string;
  _device;
  get device() {
    if (typeof this.deviceDataDict[this.oneDeviceName] == 'undefined')
      return 'undefined'
    else
      return this.deviceDataDict[this.oneDeviceName]
  }

  lanDeviceList = {};
  bleDeviceList = {};
  mqttCloseCnt = 0;

  wsClient;
  timer = [];
  userUrl: string;

  newDeviceSubject = new Subject;

  constructor(
    private http: HttpClient,
    private plt: Platform,
    // private zeroconf: Zeroconf,
    // private ble: BLE,
    private dataService: DataService,
    private permissionService: PermissionService,
    private debugService: DebugService,
    private nativeService: NativeService,
    private noticeService: NoticeService,
    private toastService: ToastService,
    private deviceUi: DeviceUiPort,
    private consoles: DeviceConsoleService,
  ) { }

  init() {
    this.dataService.initCompleted.subscribe(loaded => {
      if (loaded) {
        // console.log('启动加载');
        this.connectMqttBrokers();
        this.searchLocalDevice();
      }
    })
    // initCompleted can be the cached (even empty) directory. Wait for the
    // actual account inventory, including cards first seen on later refreshes.
    this.dataService.deviceDataLoader.subscribe(loaded => {
      if (loaded) void this.restoreDeviceConfigs();
    });
    this.dataService.authCommitCompleted.subscribe(() => {
      if (this.dataService.deviceDataLoader.value) void this.restoreDeviceConfigs();
    });
    this.dataService.authDataExpire.subscribe(state => {
      if (state) {
        this.clearV2Bindings();
        this.disconnectMqttBrokers()
      }
    })
  }

  connectMqttBrokers() {
    for (let verder of this.brokerDataList) {
      if (typeof this.brokerDataDict[verder].client == 'undefined') {
        // console.log("第一次创建");
        this.connectMqttBroker(this.brokerDataDict[verder])
      } else {
        // console.log("第二次连接");
        this.reconnectMqttBroker(this.brokerDataDict[verder])
      }
    }
  }

  closeCounter = 0;
  closeTimer;
  reconnectTimer
  connectMqttBroker(broker: BlinkerBroker) {
    try {
      console.log('connectMqttBroker:' + broker.vender);
      let mqttClient = mqtt.connect(broker.host, broker.options)
      broker.client = mqttClient;
      // console.log(broker);
      mqttClient.on('connect', () => {
        console.log('mqtt connect:' + broker.vender);
        broker.connected.next(true)
      });
      mqttClient.on('message', (topic, message: any, packet) => {
        // console.log('from:\n' + topic);
        if (DEBUG_MODE) {
          console.log('mqtt receive:\n' + message);
        }
        let data = JSON.parse(message);
        // 2019.1.2 暂时修复阿里MQTT收到两条数据的问题
        // console.log('r:', data);
        if (data.fromDevice != data.toDevice)
          this.processMessage(data);
      });
      mqttClient.on('reconnect', () => {
        console.log('mqtt reconnect:' + broker.vender);
        // if(broker.vender=='blinker'){
        // console.log(broker);
        // }
      });
      mqttClient.on('error', err => {
        console.error('mqtt error:' + err);
      });
      mqttClient.on('close', () => {
        console.log('mqtt close');
        this.closeCounter++;
        clearTimeout(this.closeTimer)
        this.closeTimer = setTimeout(() => {
          this.closeCounter = 0
        }, 3000);
        if (this.closeCounter > 5) {
          broker.connected.next(false)
          this.dataService.authCheck.next(true)
        }
      });
      mqttClient.on('offline', () => {
        console.log('mqtt offline');
      });
      //订阅topic
      mqttClient.subscribe(broker.topic.receive, { qos: 0 })

    } catch (error) {
      console.log(error);

    }
  }

  reconnectMqttBroker(broker: BlinkerBroker) {
    broker.client.reconnect();
  }

  async disconnectMqttBrokers() {
    if (typeof this.brokerDataList != 'undefined')
      for (const verder of this.brokerDataList)
        await this.disconnectMqttBroker(this.brokerDataDict[verder])
  }

  disconnectMqttBroker(broker: BlinkerBroker): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      broker.client.end(false, {}, () => {
        // broker.client = null;
        broker.connected.next(false);
        resolve(false)
      });
    })
  }

  pubMessage(device, message: string) {
    if (device?.config?.mode === 'bbp2') {
      void this.sendV2Data(device, message).catch((error) => this.handleError(error));
      return;
    }
    // 检查设备是否在局域网中,如果在则切换成ws发送
    if (this.islocalDevice(device)) {
      if (this.lanDeviceList[device.deviceName].state == 'disconnected') {
        this.connectLocalDevice(device)
      } else {
        if (typeof message == 'object')
          message = JSON.stringify(message)
        this.lanDeviceList[device.deviceName].client.send(message);
        this.send2debug(device, 'send', message)
        return;
      }
    }
    let broker: BlinkerBroker = this.brokerDataDict[device.config.broker]

    if (typeof broker == 'undefined') return;
    let mqttJson = JSON.parse(JSON.stringify(broker.dataTemplate));
    mqttJson.toDevice = device.deviceName;
    mqttJson.deviceType = device.deviceType;
    try {
      mqttJson.data = JSON.parse(message);
    } catch (error) {
      mqttJson.data = message;
    }
    // 调试用
    if (JSON.stringify(mqttJson.data) != '{"get":"state"}')
      console.log(`mqtt send:\n${JSON.stringify(mqttJson)}`);

    broker.client.publish(broker.topic.send, JSON.stringify(mqttJson), { qos: 0 })
    this.send2debug(device, 'send', message);
  }

  // 判断设备是否在本地
  islocalDevice(device) {
    if (device?.config?.isPreview && device.config.previewNearby) {
      return true
    }
    if (typeof this.lanDeviceList[device.deviceName] != 'undefined') {
      return true
    }
    if (typeof this.bleDeviceList[deviceName2id(device.deviceName)] != 'undefined') {
      return true
    }
    return false;
  }


  // 连接本地设备，如果设备ws已连接，则返回true，否则进行连接
  connectLocalDevice(device) {
    return new Promise<boolean>((resolve, reject) => {
      // if (this.lanDeviceList[device.deviceName].state == 'connected') resolve(true);
      try {
        this.lanDeviceList[device.deviceName].client = new WebSocket("ws://" + this.lanDeviceList[device.deviceName].ip + ":81");
      } catch (error) {
        console.log(error);
        resolve(false);
      }
      // this.lanDeviceList[device.deviceName].client = new WebSocket("ws://" + this.lanDeviceList[device.deviceName].ip + ":81");
      this.lanDeviceList[device.deviceName].client.onmessage = (event) => {
        // console.log(`mqtt device ${device.deviceName} ws receive:\n${event.data}`);
        let data = event.data;
        if (data.indexOf(`{"state":"connected"}`) > -1) {
          this.lanDeviceList[device.deviceName].state = 'connected';
          data = `{"state":"online"}`;
        }
        let message = {};
        message["fromDevice"] = device.deviceName;
        try {
          message["data"] = JSON.parse(data);
        }
        catch (e) {
          message["data"] = data;
        }
        this.processMessage(message);
      }
      this.lanDeviceList[device.deviceName].client.onopen = (event) => {
        // console.log(`mqtt device ${device.deviceName} ws open`);
        // resolve(true);
      };
      this.lanDeviceList[device.deviceName].client.onerror = (event) => {
        // console.log(`mqtt device ${device.deviceName} ws error`);
        this.removeLocalDevice(device)
        resolve(false);
      }
      this.lanDeviceList[device.deviceName].client.onclose = (event) => {
        // console.log(`mqtt device ${device.deviceName} ws close`);
        this.removeLocalDevice(device)
        resolve(false);
      }
    })
  }

  removeLocalDevice(device) {
    delete this.lanDeviceList[device.deviceName];
    this.notifyDeviceUpdate(device, 'local', false, 'local');
    this.queryDevice(device);
  }

  notifyDeviceUpdate(
    device: BlinkerDevice,
    key: string,
    value?: unknown,
    source = 'service'
  ) {
    device?.subject?.next({ key, value, source });
  }

  beginSwitchWaiting(device: BlinkerDevice, previousState: unknown) {
    this.switchWaiting.begin(device, previousState, (value, source) => {
      this.notifyDeviceUpdate(device, 'switch', value, source);
    });
  }

  private clearSwitchWaitingTimer(device: BlinkerDevice) {
    this.switchWaiting.complete(device);
  }

  // 将消息分发到设备对应的本地存储上
  processMessage(message) {
    // window.clearTimeout(this.timer[message.fromDevice]);
    // console.log('将消息分发到组件:' + message.fromDevice)
    // 如果该fromDevice，不在现有设备列表中，则可能是刚添加的新设备
    // if (this.deviceList.indexOf(message.fromDevice) > -1) {

    //判断添加新设备
    if (JSON.stringify(message.data) == '{"message":"Registration successful"}') {
      this.newDeviceSubject.next(deviceName2id(message.fromDevice))
      return
    }
    this.message2Device(this.deviceDataDict[deviceName2id(message.fromDevice)], message.data);
  }

  message2Device(device: BlinkerDevice, data) {
    // 这是对没有接收到心跳包的补救方式，如果接收到数据，则将设备设置为在线或已连接
    if (device.data.state == 'disconnected' || device.data.state == 'offline') {
      if (device.config.mode == 'mqtt') {
        device.data['state'] = 'online'
      } else {
        device.data['state'] = 'connected'
      }
    }
    device.data['enable'] = true
    // 处理未知数据，将其显示到debug组件中
    if (typeof (data) == 'string' || typeof (data) == "number") {
      this.send2debug(device, 'unknown', data.toString())
      this.notifyDeviceUpdate(device, 'loaded', undefined, 'device');
      return
    }
    // 处理收到的json数据
    for (let key in data) {
      // 保留关键字不允许用户改写
      if (key == "config" || key == "deviceName" || key == "deviceType") break;
      // 本地通知功能
      if (key == "notice") {
        // this.pusherService.localNotify(data[key])
        this.toastService.show({
          device: device,
          message: data[key]
        });
      }
      //缓存数据
      if (key == "switch") this.clearSwitchWaitingTimer(device);
      device.data[key] = data[key];
      if (key == "vibrate")
        this.nativeService.vibrate(data[key])
    }

    // 显示到degbug窗口
    this.send2debug(device, 'receive', JSON.stringify(data))
    this.notifyDeviceUpdate(device, 'loaded', undefined, 'device');
  }

  //搜索本地设备（局域网mdns）
  searchLocalDevice() {
    if (!this.plt.is('cordova')) return;
    this.scanMdnsDevice();
    this.scanBleDevice();
  }

  protocol = '_blinker._tcp.';
  async scanMdnsDevice() {
    for (let deviceName in this.lanDeviceList) {
      let deviceWsClient = this.lanDeviceList[deviceName].client
      try {
        if (typeof deviceWsClient.close == 'function')
          deviceWsClient.close();
      } catch (error) {
        console.log(error);
      }
    }
    this.lanDeviceList = {};

    // if (this.plt.is('android')) {
    //   this.zeroconf.watchAddressFamily = 'ipv4';
    //   await this.zeroconf.reInit();
    // }
    // this.zeroconf.watch(this.protocol, 'local.').subscribe(result => {
    //   // console.log(result);
    //   if (typeof result.service.txtRecord.mac == 'string')
    //     if ((!(result.service.name in this.lanDeviceList)) && (result.service.ipv4Addresses.length > 0)) {
    //       let device = {
    //         client: new Object,
    //         state: 'disconnected',
    //         ip: result.service.ipv4Addresses[0],
    //       }
    //       this.lanDeviceList[result.service.name] = device
    //       this.lanDeviceList[result.service.txtRecord.mac] = device
    //     }
    // });
    // setTimeout(() => {
    //   console.log("mdns devices:");
    //   console.log(this.lanDeviceList);
    //   this.zeroconf.close();
    // }, 30000);
  }

  closeScanMdnsDevice() {
    // this.zeroconf.close();
  }

  async scanBleDevice() {
    if (!this.plt.is('cordova')) return;
    // 检查蓝牙是否打开
    // if (!await this.permissionService.CheckBleAvailability({ showNotice: false })) return
    // this.bleDeviceList = {};
    // this.ble.scan([], 5).subscribe(result => {
    //   if (this.plt.is('android')) {
    //     let UUID = Uint8Array2hex(result.advertising).toUpperCase();
    //     //console.log(UUID);
    //     //在这里添加其他的蓝牙服务ID来过滤
    //     if ((UUID.indexOf("02E0FF") != -1) || (UUID.indexOf("02F0FF") != -1) || (UUID.indexOf("03E0FF") != -1) || (UUID.indexOf("03F0FF") != -1))
    //       this.bleDeviceList[mac2name(result)] = "ble";
    //   }
    //   else if (typeof (result.advertising.kCBAdvDataServiceUUIDs) != 'undefined') {
    //     let UUIDs = result.advertising.kCBAdvDataServiceUUIDs;
    //     for (let i = 0; i < UUIDs.length; i++) {
    //       if ((UUIDs[i].indexOf("FFE0") != -1) || ((UUIDs[i].indexOf("FFF0") != -1))) {
    //         console.log(UUIDs[i]);
    //         if (typeof (result.advertising.kCBAdvDataManufacturerData) != 'undefined') {
    //           let data = new Uint8Array(result.advertising.kCBAdvDataManufacturerData);
    //           if (data.length <= 12) {
    //             this.bleDeviceList[mac2name(result)] = "ble";
    //           }
    //         }
    //       }
    //     }
    //   }
    // });
    // setTimeout(() => {
    //   console.log("ble devices:");
    //   console.log(this.bleDeviceList);
    //   this.ble.stopScan().then(() => { console.log('ble scan stopped'); });
    // }, 3900);
  }

  // 查询设备是否在线
  queryDevice(device: BlinkerDevice) {
    if (device.config.mode === 'bbp2') {
      const id = this.logicalDeviceId(device);
      if (id) this.bindV2Device(device, id);
      // Inventory queries observe subscribed Presence; they never wake every
      // gateway child. Explicit page/read synchronization owns connection demand.
      return;
    }
    // MQTT设备,且APP已经在该broker中注册
    if (device.config.mode == "mqtt" && this.brokerDataList.indexOf(device.config.broker) > -1) {
      let connected: Subscription = this.brokerDataDict[device.config.broker].connected.subscribe(state => {
        if (state) {
          device.data['state'] = 'waiting';
          this.notifyDeviceUpdate(device, 'state', 'waiting', 'query');
          this.pubMessage(device, `{"get":"state"}`);
          // 如果之前在线，但3秒后，设备没有反馈，那么再发一次心跳，确保设备状态正确查询
          setTimeout(() => {
            if (device.data['enable'] && device.data.state != "online")
              this.pubMessage(device, `{"get":"state"}`);
          }, 3000);
          setTimeout(() => {
            if (device.data.state != "online") {
              device.data.state = "offline";
              device.data['enable'] = false
              this.notifyDeviceUpdate(device, 'state', 'offline', 'timeout');
            }
          }, 6000);
          setTimeout(() => {
            connected.unsubscribe();
          }, 100);
        }
      })
    }
    //BLE\WIFI设备
    else if (device.data.state == "connected")
      this.sendData(device, `{"get":"state"}`);
  }

  // 查询实时数据
  queryRealtimeData(device, layouterData) {
    if (device?.config?.mode === 'bbp2') {
      this.queryDevice(device);
      return;
    }
    let realtimeKeys = layouterData['rt'];
    if (typeof realtimeKeys == 'undefined') return
    if (realtimeKeys.length > 0)
      this.sendData(device, JSON.stringify({ "rt": realtimeKeys }));
  }

  queryDevices() {
    try {
      for (let deviceName in this.deviceDataDict) {
        this.queryDevice(this.deviceDataDict[deviceName]);
      }
    } catch (error) {
      console.warn(error);
    }
  }

  connectDeviceTimer;
  connectDevice(device: any, mode: string = "show") {
    if (device?.config?.mode === 'bbp2') {
      const id = this.logicalDeviceId(device);
      if (!id) return Promise.resolve(false);
      this.bindV2Device(device, id);
      return this.deviceUi.connect(id)
        .then(() => true)
        .catch((error) => this.handleError(error));
    }
    return new Promise<boolean>(async (resolve, reject) => {
      if (!this.plt.is('cordova')) return resolve(false);
      //连接超时6秒。移除连接定时器情况：1.连接成功；2.退出页面
      this.connectDeviceTimer = setTimeout(() => {
        if (mode == "show")
          this.noticeService.showToast('timeoutConnect')
        this.disconnectDevice(device);
        return resolve(false);
      }, 6000);
      if (device.data.state != "disconnected") {
        device.data.state = "disconnected";
        this.notifyDeviceUpdate(
          device,
          'state',
          'disconnected',
          'local'
        );
      }
      if (device.config.mode == "ble") {
        // if (! await this.permissionService.CheckBleAvailability()) return resolve(false);
        if (mode == "show")
          await this.noticeService.showLoading('connect')
        let result:any = await this.connectBleDevice(device)
        return resolve(result);
      }
    })

  }

  disconnectDevice(device) {
    if (!this.plt.is('cordova')) return;
    //清除连接定时器
    window.clearTimeout(this.connectDeviceTimer);
    this.noticeService.hideLoading();
    if (device.config.mode == "ble") {
      this.disconnectBleDevice(device);
    }
  }

  sendTimerList = {};
  fullMqttDateList = {};
  sendData(device, data) {
    if (device?.config?.mode === 'bbp2') {
      void this.sendV2Data(device, data).catch((error) => this.handleError(error));
      return;
    }
    // MQTT发送，带合并数据功能，如果不需要合并数据，直接使用pubMessage
    if (device.config.mode == "mqtt") {
      if (isJson(data)) {
        // 如果队列中有这个数据，进行合并
        if (typeof this.fullMqttDateList[device.deviceName] == 'undefined') this.fullMqttDateList[device.deviceName] = '';
        let ob = this.fullMqttDateList[device.deviceName] == '' ? {} : JSON.parse(this.fullMqttDateList[device.deviceName]);
        let ob2 = JSON.parse(data)
        this.fullMqttDateList[device.deviceName] = JSON.stringify(Object.assign(ob, ob2))
        if (typeof this.sendTimerList[device.deviceName] != 'undefined') window.clearTimeout(this.sendTimerList[device.deviceName]);
        //检查设备是否是本地设备,是否已连接
        let deviceInLocal = false;
        if (this.islocalDevice(device)) {
          if (this.lanDeviceList[device.deviceName].state == 'connected')
            deviceInLocal = true
        }
        this.sendTimerList[device.deviceName] = setTimeout(() => {
          this.pubMessage(device, this.fullMqttDateList[device.deviceName]);
          this.fullMqttDateList[device.deviceName] = '';
          delete this.sendTimerList[device.deviceName];
        }, deviceInLocal ? 10 : 100)  // 这个修改合并频率
      } else {
        this.pubMessage(device, data);
      }
    }
    // BLE/WIFI发送
    if (!this.plt.is('cordova')) return
    if (typeof data == 'string') {
      if (data[data.length - 1] != '\n') data = data + '\n';
    }
    if (device.data.state != 'disconnected') {
      if (device.config.mode == "ble") {
        this.send2ble(device, data);
      }
    }
  }

  //搜索并连接到指定ble设备
  lastbuf = new Uint8Array(10240);
  lastbufcnt = 0;
  bleUUID = null;

  connectBleDevice(device) {
    // return new Promise<boolean>((resolve, reject) => {
    //   // this.noticeService.showLoading('connect');
    //   if (this.bleUUID != null)
    //     this.ble.disconnect(this.bleUUID);
    //   console.log("scanBle");
    //   this.ble.startScan([]).subscribe(result => {
    //     console.log(result);
    //     if (this.plt.is('android') || (typeof (result.advertising.kCBAdvDataManufacturerData) != 'undefined')) {
    //       if (deviceName2id(device.deviceName) == mac2name(result)) {
    //         this.ble.stopScan();
    //         console.log('connect ble device:' + result.id)
    //         window.clearTimeout(this.connectDeviceTimer);
    //         this.ble.connect(result.id).subscribe(async data => {
    //           this.bleUUID = result.id;
    //           console.log(data);
    //           await this.noticeService.hideLoading();
    //           if (device.data.state != "connected") device.data.state = "connected";
    //           this.lastbuf.fill(0);
    //           this.lastbufcnt = 0;
    //           this.ble.startNotification(result.id, 'FFE0', 'FFE1').subscribe(buffer => {
    //             let buftmp = new Uint8Array(buffer[0]);
    //             this.lastbuf.set(buftmp, this.lastbufcnt);
    //             this.lastbufcnt += buftmp.length;
    //             while (this.lastbuf.indexOf(10) > -1) {//找到/n，转字符串后测试是否能转json
    //               let index = this.lastbuf.indexOf(10);
    //               let fullMessage = transcoding(this.lastbuf);
    //               console.log(fullMessage);
    //               let message = {};
    //               message["fromDevice"] = device.deviceName;
    //               if (fullMessage.indexOf('{') > -1) {
    //                 try {
    //                   message["data"] = JSON.parse(fullMessage);
    //                 }
    //                 catch (e) {
    //                   message["data"] = fullMessage;
    //                 }
    //               }
    //               else message["data"] = fullMessage;
    //               // console.log(message)
    //               this.processMessage(message);
    //               let slicetmp = this.lastbuf.slice(index + 1, this.lastbufcnt);
    //               this.lastbuf.fill(0);
    //               this.lastbuf.set(slicetmp);
    //               this.lastbufcnt -= index + 1;
    //             }
    //           });
    //           return resolve(true);
    //         },
    //           error => {
    //             this.bleUUID = null;
    //             if (device.data.state != "disconnected") device.data.state = "disconnected";
    //             console.log(error);
    //             return resolve(false);
    //           }
    //         );
    //       }
    //     }
    //   },
    //     error => {
    //       console.log(error);
    //       // 提示开启手机定位服务
    //       if (error == 'Location Services are disabled') {
    //         this.noticeService.showAlert('bleNeedLocation');
    //       }
    //     }
    //   );
    // })
  }

  async disconnectBleDevice(device) {
    // this.ble.stopScan();
    // this.ble.stopStateNotifications();
    // this.ble.disconnect(this.bleUUID);
    // if (device.data.state != "disconnected") device.data.state = "disconnected";
    // this.bleUUID = null;
    // //清空缓存
    // this.lastbuf.fill(0);
  }

  //发送ble数据
  lastSendTime = 0;
  send2ble(device, message: string) {
    // console.log('send2ble');
    // if (this.plt.is('android')) {
    //   // console.log("ble message");
    //   console.log(message);
    //   let t = this.lastSendTime - new Date().getTime();
    //   this.lastSendTime = new Date().getTime();
    //   if (t < 0) t = 0;
    //   let i = 0;
    //   for (i = 0; i < message.length; i += 20) {
    //     let tmp = message.slice(i, i + 20);
    //     let delay = i + t;
    //     setTimeout(() => {
    //       this.ble.writeWithoutResponse(this.bleUUID, 'ffe0', 'ffe1', str2ab(tmp))
    //     }, delay);
    //   }
    //   this.lastSendTime = this.lastSendTime + i + t;
    // }
    // else {
    //   this.ble.writeWithoutResponse(this.bleUUID, 'ffe0', 'ffe1', str2ab(message))
    // }
    // this.send2debug(device, 'send', message)
  }

  async isWifiAvailable() {
    // if (await this.permissionService.CheckWifiAvailability()) {
    //   return true;
    // } else {
    //   this.noticeService.showAlert('openWifi');
    //   return false;
    // }
  }

  // 把发送的数据显示到debug组件
  send2debug(device, type, data) {
    if (this.debugService.enable)
      this.debugService.update({ deviceName: device.deviceName, type: type, data: data });
  }

  //saveDeviceConfig后需要调用loadConifg更新本地的config
  saveDeviceConfig(device, deviceConfig) {
    if (device.config.mode === 'bbp2'
      && Object.keys(deviceConfig).length > 0
      && Object.keys(deviceConfig).every(key => ['component', 'panelMode', 'customPanel', 'layouter', 'customName', 'hiddenEndpointKeys', 'image'].includes(key))) {
      const image = deviceConfig.image;
      const session = !device.config.isShared ? this.inventorySession() : undefined;
      return this.http.patch<{ status: number; data?: unknown }>(API.DEVICE_V2.UI_CONFIG(device.deviceName), deviceConfig)
        .pipe(timeout({ first: 8000 }))
        .toPromise().then(response => {
          if (response?.status !== 200) return false;
          if (session && this.currentCard(device, session)) {
            const load = this.configLoads.get(device.config);
            if (load && image !== undefined) load.imageSaved = true;
            if (load && Object.keys(deviceConfig).some(key => key !== 'image')) load.configEdited = true;
            rememberCatalogImage(session.scope, device.deviceName, device.deviceType, image, response.data);
          }
          return true;
        }).catch(() => false);
    }
    if (device.config.mode === 'bbp2') return Promise.resolve(false);
    return this.http
      .post(API.DEVICE.SAVE_CONFIG,
        {
          "uuid": this.uuid,
          'token': this.token,
          "deviceName": device.deviceName,
          "deviceConfig": JSON.stringify(deviceConfig)
        })
      .toPromise()
      .then(response => {
        console.log(response);
        let data = JSON.parse(JSON.stringify(response));
        if (data.message == 1000) {
          return true;
        } else {
          return false;
        }
      })
      .catch(this.handleError);
  }

  loadDeviceConfig(device, current = () => true) {
    if (cloudConsole(device) && device.config.isShared) {
      const epoch = this.dataService.sessionEpoch;
      return this.consoles.get(device.deviceName).then(record => {
        // A later inventory may reuse this config but revoke its edit rights.
        // Only the exact card that started the lookup may apply its receipt.
        if (!current() || epoch !== this.dataService.sessionEpoch || this.deviceDataDict[device.deviceName] !== device) return undefined;
        installConsole(device, record);
        return { ...record.uiConfig, component: 'DeviceV2' };
      }).catch(() => undefined);
    }
    if (device.config.mode === 'bbp2') {
      return this.http.get<{ status?: number; data: Record<string, unknown> }>(API.DEVICE_V2.UI_CONFIG(device.deviceName))
        .pipe(timeout({ first: 8000 }))
        .toPromise().then(response => response?.status === undefined || response.status === 200
          ? response?.data : undefined).catch(() => undefined);
    }
    return this.http.get(API.DEVICE.LOAD_CONFIG, {
      params: {
        uuid: this.uuid,
        token: this.token,
        deviceName: device.deviceName
      }
    })
      .toPromise()
      .then(response => {
        console.log(response);
        let data = JSON.parse(JSON.stringify(response));
        if (data.message == 1000) {
          return data.detail;
        }
      })
      .catch(this.handleError);
  }

  //读取设备Layouter配置
  loadDeviceLayouter(device) {
    this.loadDeviceConfig(device).then(config => {
      device.config.layouter = config.layouter
    })
  }

  // 检查设备当前版本
  checkDeviceVersion(device): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      if (typeof device.data.version == "undefined") {
        this.pubMessage(device, `{"get":"version"}`);
        setTimeout(() => {
          if (typeof device.data.version != 'undefined') {
            this.checkDeviceNewVersion(device);
            return device.data.version
          } else {
            return '0.0.0'
          }
        }, 2500);
      } else {
        setTimeout(() => {
          this.checkDeviceNewVersion(device);
          return device.data.version
        });
      }
    })
  }

  // 查询设备最新版本号
  checkDeviceNewVersion(device): Promise<boolean> {
    if (typeof device.data.version == 'undefined') {
      console.log('no found version info');
      return new Promise((resolve, reject) => { resolve(false) })
    }
    if (device.data.version != '0.0.0' && typeof device.data.newVersion == 'undefined')
      return this.http.get(API.DEVICE.NEW_VERSION, {
        params: {
          deviceName: device.deviceName,
          uuid: this.uuid,
          token: this.token
        }
      })
        .toPromise()
        .then(response => {
          console.log(response);
          let data = JSON.parse(JSON.stringify(response));
          if (data.message == 1000) {
            device.data['newVersion'] = data.detail.version
            if (device.data.newVersion == null) return false
            device.data['newVersionDescription'] = data.detail.description
            if (isNewerVersion(device.data.version, device.data.newVersion)) {
              device.data['hasNewVersion'] = true;
              return true;
            }
            return false
          } else
            return false;
        })
        .catch(this.handleError);
  }

  // 查询设备OTA更新状态
  checkDeviceUpdate(device) {
    return this.http
      .get(API.DEVICE.OTA_STATE, {
        params: {
          deviceName: device.deviceName,
          uuid: this.uuid,
          token: this.token
        }
      })
      .toPromise()
      .then(response => {
        // console.log('checkDeviceUpdate:');
        console.log(response);
        let data = JSON.parse(JSON.stringify(response));
        if (data.message == 1000)
          if (typeof data.detail.upgradeData.step != 'undefined')
            return data.detail.upgradeData.step;
      })
      .catch(this.handleError);
  }

  private logicalDeviceId(device: BlinkerDevice): string {
    return String(device.id || device.deviceName || '').trim();
  }

  private inventorySession() {
    const data = this.dataService;
    const auth = data.auth;
    if (!auth?.uuid || !data.isAuthCommitted || data.user.id !== auth.uuid ||
      data.ownedDeviceCount === null || wiFiProvCloudBoundary.blocked) return;
    const binding = getAuthSessionBinding(auth);
    try {
      if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
      return { epoch: data.sessionEpoch, region: binding.scope.region,
        scope: { authority: binding.scope.authority, accountId: auth.uuid } };
    } catch { return; }
  }

  private currentCard(device: BlinkerDevice, session: NonNullable<ReturnType<DeviceService['inventorySession']>>): boolean {
    const now = this.inventorySession();
    const card = this.deviceDataDict[device.deviceName];
    return !!card && !!now && now.epoch === session.epoch && now.region === session.region &&
      now.scope.authority === session.scope.authority && now.scope.accountId === session.scope.accountId &&
      card.config === device.config && card.deviceType === device.deviceType &&
      !card.config.disabled && !card.config.isPreview && (!card.config.isShared || card === device);
  }

  private async restoreDeviceConfigs(): Promise<void> {
    const session = this.inventorySession();
    if (!session) return;
    const recent = recentImageOnlyConfigs(session.scope);
    const deviceNames = Array.isArray(this.deviceDataList)
      ? [...this.deviceDataList]
      : [];
    await Promise.all(
      deviceNames.map(async (deviceName) => {
        const device = this.deviceDataDict[deviceName] as
          | BlinkerDevice
          | undefined;
        if (!device || device.config.isPreview) return;
        if (device.config.disabled) {
          this.configLoads.delete(device.config);
          return;
        }
        const prior = this.configLoads.get(device.config);
        if (prior?.epoch === session.epoch && (!prior.pendingShare || prior.pendingShare === device)) return;
        const icon = recent.get(deviceName);
        if (icon && cloudConsole(device) && device.config.isShared === false &&
          icon.type === device.deviceType && icon.image === device.config.image) return;
        const load = { epoch: session.epoch, imageSaved: false, configEdited: false,
          pendingShare: device.config.isShared ? device : undefined };
        this.configLoads.set(device.config, load);
        const current = () => this.configLoads.get(device.config) === load && this.currentCard(device, session);
        const config = await this.loadDeviceConfig(device, current);
        if (!this.isRecord(config) || !current()) {
          if (this.configLoads.get(device.config) === load) this.configLoads.delete(device.config);
          return;
        }
        load.pendingShare = undefined;

        const previousComponent = device.config.component;
        const transportConfig = {
          mode: device.config.mode,
          broker: device.config.broker,
          disabled: device.config.disabled,
          isShared: device.config.isShared,
          isPreview: device.config.isPreview,
        };
        const previousImage = device.config.image;
        Object.assign(device.config, config, transportConfig);
        if (!device.config.isShared && device.config.mode === 'bbp2') {
          // A confirmed icon edit may have overtaken this initial GET.
          if (load.imageSaved) device.config.image = previousImage;
          else {
            device.config.image = typeof config['image'] === 'string' && config['image']
              ? config['image'] : DEFAULT_INVENTORY_IMAGE;
            rememberCatalogImage(session.scope, deviceName, device.deviceType, device.config.image,
              load.configEdited ? undefined : config);
          }
        }
        const componentChanged =
          previousComponent !== device.config.component;
        this.notifyDeviceUpdate(
          device,
          componentChanged ? 'component' : 'loaded',
          device.config.component,
          'config',
        );
      }),
    );
  }

  private bindV2Device(
    device: BlinkerDevice,
    logicalDeviceId: string,
  ): void {
    const current = this.v2Bindings.get(logicalDeviceId);
    if (current) {
      if (current.device !== device) {
        current.device = device;
        if (current.snapshot) {
          this.applyV2Snapshot(current, current.snapshot);
        }
      }
      return;
    }

    const binding: V2DeviceBinding = {
      device,
      subscriptions: new Subscription(),
      bridgedKeys: new Set<string>(),
    };
    this.v2Bindings.set(logicalDeviceId, binding);
    binding.subscriptions.add(
      this.deviceUi.watchState(logicalDeviceId).subscribe({
        next: (snapshot) => {
          if (this.v2Bindings.get(logicalDeviceId) === binding) {
            this.applyV2Snapshot(binding, snapshot);
          }
        },
        error: (error) => this.handleError(error),
      }),
    );
    binding.subscriptions.add(
      this.deviceUi.watchEvents(logicalDeviceId).subscribe({
        next: (event) => {
          if (this.v2Bindings.get(logicalDeviceId) === binding) {
            this.applyV2Event(binding, event);
          }
        },
        error: (error) => this.handleError(error),
      }),
    );
  }

  private applyV2Snapshot(
    binding: V2DeviceBinding,
    snapshot: DeviceUiSnapshot,
  ): void {
    binding.snapshot = snapshot;
    const data = this.deviceData(binding.device);
    const endpointKeys = new Set(
      snapshot.endpoints.map((endpoint) => endpoint.key),
    );
    for (const key of binding.bridgedKeys) {
      if (!endpointKeys.has(key)) delete data[key];
    }
    binding.bridgedKeys = endpointKeys;

    for (const endpoint of snapshot.endpoints) {
      if (typeof endpoint.value === 'undefined') continue;
      data[endpoint.key] = this.jsonSafeV2Value(endpoint.value);
      if (endpoint.key === 'switch') {
        this.clearSwitchWaitingTimer(binding.device);
      }
    }
    data['state'] = snapshot.stateFresh ? 'online' : 'waiting';
    data['enable'] = snapshot.stateFresh;
    this.notifyDeviceUpdate(
      binding.device,
      'loaded',
      undefined,
      'bbp2-state',
    );
  }

  private applyV2Event(
    binding: V2DeviceBinding,
    event: DeviceUiEvent,
  ): void {
    const data = this.deviceData(binding.device);
    for (const [key, value] of Object.entries(event.values)) {
      if (typeof value === 'undefined') continue;
      data[key] = this.jsonSafeV2Value(value);
      binding.bridgedKeys.add(key);
      if (key === 'switch') this.clearSwitchWaitingTimer(binding.device);
    }
    this.notifyDeviceUpdate(
      binding.device,
      'loaded',
      undefined,
      'bbp2-event',
    );
  }

  private deviceData(device: BlinkerDevice): Record<string, unknown> {
    if (!this.isRecord(device.data)) device.data = {};
    return device.data;
  }

  private jsonSafeV2Value(value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Uint8Array) return Array.from(value);
    if (Array.isArray(value)) {
      return value.map((item) => this.jsonSafeV2Value(item));
    }
    if (this.isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          this.jsonSafeV2Value(item),
        ]),
      );
    }
    return value;
  }

  private clearV2Bindings(): void {
    for (const binding of this.v2Bindings.values()) {
      binding.subscriptions.unsubscribe();
    }
    this.v2Bindings.clear();
  }

  private async sendV2Data(
    device: BlinkerDevice,
    data: unknown,
  ): Promise<void> {
    const logicalDeviceId = this.logicalDeviceId(device);
    if (!logicalDeviceId) throw new Error('设备标识无效');
    this.bindV2Device(device, logicalDeviceId);

    const message = typeof data === 'string'
      ? JSON.parse(data)
      : data;
    if (!this.isRecord(message)) throw new Error('bbp2 指令必须是 JSON 对象');

    const payload = this.isRecord(message['set'])
      ? message['set']
      : message;
    const commands = Object.entries(payload).filter(([key]) => !['get', 'set', 'rt'].includes(key));
    // Only an explicit read may wait for connection preparation. A mixed
    // get+set must never retain a control operation behind the ready wait.
    if (!commands.length && 'get' in message) await this.deviceUi.connect(logicalDeviceId);
    for (const [key, value] of commands) {
      await this.deviceUi.sendCommand(logicalDeviceId, key, value);
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  handleError(error: any): boolean {
    console.error('An error occurred', error);
    return false;
  }
}
