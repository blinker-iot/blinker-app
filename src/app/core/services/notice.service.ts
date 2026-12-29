import { Injectable, inject, OnDestroy } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import {
  ToastController,
  LoadingController,
  AlertController
} from '@ionic/angular/standalone';
// import { OpenNativeSettings } from '@awesome-cordova-plugins/open-native-settings/ngx';
import { TipService } from './tip.service';

// OAuth callbacks can arrive before the selected language finishes loading.
const accountMessages = {
  githubNeedsWechat: '绑定微信后即可完成登录。',
  githubLoginFailed: 'GitHub 登录未完成，请重试。',
  wechatAuthorizationExpired: '微信授权已过期，请重新授权。',
  emailBindingExpired: '验证已过期，请重新登录。',
  wechatBindingCancelled: '已取消微信授权。',
  wechatBindingConflict: '微信已绑定其他账号，请使用原账号登录。',
  emailBindingConflict: '该邮箱已被其他账号使用。',
  wechatNotInstalled: '请先安装微信。',
  wechatNativeOnly: '请在 Android 或 iOS App 中绑定微信。',
  wechatBindingFailed: '微信绑定未完成，请重试。',
  wechatLoginFailed: '微信登录未完成，请重试或使用邮箱验证码。',
  emailBindingFailed: '请检查邮箱验证码后重试。',
  emailLoginFailed: '邮箱登录失败，请检查验证码。',
  needValidPhone: '请输入有效的中国大陆手机号。',
  needSmsCode: '请输入 6 位短信验证码。',
  smsCodeSent: '短信验证码已发送。',
  codeRateLimited: '验证码请求过于频繁，请等倒计时结束后再试。',
  smsDailyLimit: '本机今日短信验证码申请已达上限。请改用邮箱登录，或等倒计时结束后再试。',
  phoneLoginFailed: '手机号登录失败，请检查验证码后重试。',
  phoneAccountReviewRequired: '请使用原登录方式核验账号，或联系支持。',
  phoneVerificationExpired: '手机号验证已过期，请重新验证手机号。',
  phoneBindingConflict: '该邮箱已绑定其他手机号，请使用原账号登录。',
  phoneCompletionFailed: '无法确认登录结果，请重新验证手机号。',
  emailChangeFailed: '更换邮箱失败，请检查验证码和新邮箱。',
  emailChanged: '邮箱已更换，请重新登录。',
  wechatBinding: '等待微信授权…',
};

@Injectable({
  providedIn: 'root',
})
export class NoticeService implements OnDestroy {
  private readonly translate = inject(TranslateService, { optional: true });
  toast;
  alert;
  loading?: HTMLIonLoadingElement;
  loadTimer?: number;
  private loadingRevision = 0;

  toastCodeList = [
    -1,
    1100, 1101,
    1200, 1201, 1202,
    1400, 1401, 1402, 1403, 1404, 1405, 1406, 1407, 1408, 1409, 1410,
    9999, 1412,
    'doubleClickExit', 'newPasswordNotMatch', 'userNameLengthToLong', 'needUserNameLength',
    'needPasswordLength', 'needPassword', 'needPhoneNumberOrUserName', 'needValidEmail', 'needVerifyCode',
    'codeSent', 'sendCodeFailed', 'sendingCode', 'copySuccess', 'importSuccess',
    'timeoutConnect', 'tooManyComponents', 'notPlaced', 'tooMuchAction', 'canNotBeUsed', 'canNotBeUsed2',
    'noNetwork', 'bleNeedLocation',
    'tooLongRoomName', 'sameRoomName', 'tooManyRooms',
    'tooManyScenes', 'tooLongSceneName', 'sameSceneName',
    'deviceShareLimit',
    'geolocationUpdated',
    'permissionDenied',
    'notJson'
  ];
  alertCodeList = [
    1300, 1301,
    1500, 1501, 1502, 1503, 1504, 1505, 1506, 1507, 1508, 1509, 1510,
    "openLocation", 'openWifi', "openBluetooth", 'addDeviceSuccess', 'addDeviceNoFound', 'addDeviceTimeout',
    'updateInstalled', 'changePasswordSuccess', 'noAction', 'timingOffline', 'ShortcutPinnedSuccessfully'
  ];
  // loadingCodeList;

  constructor(
    private toastCtrl: ToastController,
    private loadingCtrl: LoadingController,
    private alertCtrl: AlertController,
    // private openNativeSettings: OpenNativeSettings,
    private tipService: TipService
  ) {
  }

  init() {
  }

  lastTime = 0;
  lastCode = 0;


  private accountText(code: string, fallback: string): string {
    const key = 'ACCOUNT.NOTICE.' + code;
    const text = this.translate?.instant(key);
    return typeof text === 'string' && text && text !== key ? text : fallback;
  }

  async showToast(code, delay = 5000) {
    this.hideLoading();
    if (Object.hasOwn(accountMessages, code)) {
      const type = code === 'emailChanged' || code === 'smsCodeSent' ? 'success' : code.endsWith('Failed') ? 'error' : 'warn';
      this.tipService.show({ message: this.accountText(code, accountMessages[code]), type });
    } else if (['needValidEmail', 'needVerifyCode', 'codeSent', 'sendCodeFailed'].includes(code)) {
      this.tipService.show({ ...this.mess[code], message: this.accountText(code, this.mess[code].message) });
    } else if (typeof this.mess[code.toString()] != 'undefined')
      this.tipService.show(this.mess[code.toString()])
    else
      this.tipService.show({ message: code.toString(), delay: delay })
  }

  private messageRetry?: HTMLIonToastElement;

  dismissMessageRetry(): void {
    const toast = this.messageRetry;
    this.messageRetry = undefined;
    if (toast) void toast.dismiss().catch(() => undefined);
  }

  async offerMessageRetry(current: () => boolean, retry: () => void): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: '未能打开这条消息',
      duration: 8000,
      buttons: [
        { text: '关闭', role: 'cancel' },
        { text: '重新打开', handler: retry },
      ],
    });
    if (!current()) { toast.remove(); return; }
    this.messageRetry = toast;
    try {
      const closed = toast.onDidDismiss();
      await toast.present();
      if (!current() && this.messageRetry === toast) this.dismissMessageRetry();
      await closed;
    } finally {
      if (this.messageRetry === toast) this.messageRetry = undefined;
    }
  }

  async showAlert(code) {
    this.hideLoading();
    if (typeof code == 'string')
      this.alert = await this.alertCtrl.create({
        message: code,
      })
    else
      this.alert = await this.alertCtrl.create(this.mess[code.toString()])
    this.alert.present()
  }

  async showLoading(content): Promise<void> {
    // Retire the previous request before yielding: either create or present can
    // finish after a hide, a replacement, or destruction of the service.
    const revision = ++this.loadingRevision;
    await this.dismissLoading();
    if (revision !== this.loadingRevision) return;
    const options = ['login', 'sendingCode', 'wechatBinding'].includes(content)
      ? { message: this.accountText(content, accountMessages[content] ?? this.loadingMess[content]?.message ?? '正在发送验证码…') }
      : this.loadingMess[content];
    let overlay: HTMLIonLoadingElement | undefined;
    try {
      overlay = await this.loadingCtrl.create(options);
      if (revision !== this.loadingRevision) {
        // Ionic dismiss() is a no-op on an overlay that was never presented.
        overlay.remove();
        return;
      }
      await overlay.present();
    } catch (error) {
      overlay?.remove();
      if (revision === this.loadingRevision) throw error;
      return;
    }
    if (revision !== this.loadingRevision) {
      await this.dismissOverlay(overlay);
      return;
    }
    this.loading = overlay;
    if (['connect', 'login', 'load'].includes(content)) {
      // A timeout only retires this spinner. It cannot decide the operation's outcome.
      this.loadTimer = window.setTimeout(() => {
        if (revision === this.loadingRevision && this.loading === overlay) void this.hideLoading();
      }, 10_000);
    }
  }

  async hideLoading(): Promise<void> {
    ++this.loadingRevision;
    await this.dismissLoading();
  }

  private async dismissLoading(): Promise<void> {
    if (this.loadTimer !== undefined) {
      window.clearTimeout(this.loadTimer);
      this.loadTimer = undefined;
    }
    const overlay = this.loading;
    this.loading = undefined;
    if (overlay) await this.dismissOverlay(overlay);
  }

  private async dismissOverlay(overlay: HTMLIonLoadingElement): Promise<void> {
    try {
      if (await overlay.dismiss()) return;
    } catch { /* A failed dismissal must not strand the backdrop. */ }
    overlay.remove();
  }

  ngOnDestroy(): void {
    void this.hideLoading();
  }

  hideAlert() {
    if (this.alert) {
      this.alert.dismiss();
    }
  }

  loadingMess = {
    "connect": {
      message: `连接中...`,
      enableBackdropDismiss: true
    },
    "login": {
      message: `登录中...`
    },
    "cancelAccount": {
      message: `正在注销 Blinker 服务账号...`
    },
    "load": {
      message: `加载中...`
    },
    "upload": {
      message: `上传中...`
    },
    "addDevice": {
      message: `设备注册中...`
    },
    "updateDownloading": {
      message: `更新下载中...`
    },
    "updateInstalling": {
      message: `更新安装中...`
    },
    "loadingTiming": {
      message: `同步定时任务中...`
    }
  }

  mess = {
    "-1": {
      message: '未知错误',
      type: 'error'
    },
    '1100': {
      message: 'Error:1100',
      type: 'error'
    },
    '1101': {
      message: 'Error:1101',
      type: 'error'
    },
    '1200': {
      message: '短信发送失败，请稍后再试',
      type: 'error'
    },
    '1201': {
      message: '短信验证码错误',
      type: 'error'
    },
    '1202': {
      message: 'Error:1202',
      type: 'error'
    },
    '1300': {
      message: 'Error:1300',
      type: 'error'
    },
    '1301': {
      message: 'Error:1301',
      type: 'error'
    },
    '1400': {
      message: '用户名或密码错误',
      type: 'warn',
    },
    '1401': {
      message: '该手机号已注册过，请直接登录',
      type: 'warn'
    },
    '1402': {
      message: '用户名修改失败，新用户名已存在',
      type: 'warn'
    },
    '1403': {
      message: '用户信息获取失败，请稍后再试',
      type: 'error'
    },
    '1404': {
      message: '密码错误',
      type: 'warn'
    },
    '1405': {
      message: 'Error:1405',
      type: 'error'
    },
    '1406': {
      message: 'Error:1406',
      type: 'error'
    },
    '1407': {
      message: '用户名格式错误，修改失败',
      type: 'warn'
    },
    '1408': {
      message: '登录超时，或账号已在其他设备登录，请重新登录',
      type: 'warn'
    },
    '1409': {
      message: 'Error:1409',
      type: 'warn'
    },
    '1410': {
      message: '设备信息获取失败，请稍后再试',
      type: 'error'
    },
    '1412': {
      message: '没有找到这个用户，请确认该手机号是否正确',
      type: 'warn'
    },
    '1500': {
      message: '添加设备失败',
      type: 'error'
    },
    '1501': {
      message: 'Error:1501',
      type: 'error'
    },
    '1502': {
      message: '解绑设备失败',
      type: 'error'
    },
    '1503': {
      header: '保存设备配置失败',
      message: '可能是服务器错误造成了这个问题，请稍后再试',
      buttons: ['重试']
    },
    '1504': {
      message: '获取设备配置失败',
      duration: 3000,
      position: 'top'
    },
    '1505': {
      header: '设备添加失败',
      message: '该设备已被他人绑定，请先解绑设备，再进行配置',
      buttons: ['重试']
    },
    '1506': {
      message: 'Error:1506',
      duration: 3000,
      position: 'top'
    },
    '1507': {
      message: '获取设备数据失败',
      duration: 3000,
      position: 'top'
    },
    '1508': {
      header: '暂不支持该设备',
      message: '设备支持情况可见https://blinker-iot.com/',
      buttons: ['重试']
    },
    '1509': {
      message: 'Error:1509',
      type: 'error'
    },
    '1510': {
      header: 'MQTT设备数量超出限制',
      message: '当前账户设备数量已达上限,如需更多设备，请通过点灯官网(https://diandeng.tech)购买服务',
      buttons: ['确认']
    },
    '1801': {
      message: '想将设备分享给另一个你？再注册一个账号吧',
      type: 'warn'
    },
    '9999': {
      message: '服务器未响应，请稍后再试',
      type: 'warn'
    },
    'noNetwork': {
      message: '无法连接网络，请检查是否连接了wifi或移动网络',
      type: 'warn'
    },
    'noNetworkError': {
      message: '无法连接网络，请检查手机设置是否阻止了后台网络通信',
      type: 'warn'
    },
    'addDeviceSuccess': {
      header: '设备添加成功',
      message: '现在，你已经可以控制该设备',
      buttons: ['开始使用']
    },
    'copySuccess': {
      message: '已复制到剪切板',
      type: 'done'
    },
    'importSuccess': {
      message: '数据导入成功',
      type: 'done'
    },
    // "getMqttKeySuccess":{

    // }
    // 'addDeviceRegistered': {
    //   header: '设备添加失败',
    //   message: '设备已被他人绑定，请先解绑设备，再进行配置',
    //   buttons: ['重试']
    // },
    'addDeviceNoFound': {
      header: '没有发现设备',
      message: '请确保设备已上电，且黄灯闪烁，靠近设备，再重新尝试',
      buttons: ['重试']
    },
    'addDeviceTimeout': {
      header: '设备添加失败',
      message: '请确保设备已上电，且黄灯闪烁，靠近设备，再重新尝试',
      buttons: ['重试']
    },
    "openBluetooth": {
      header: '未开启蓝牙',
      message: '请先打开蓝牙，再进行相关操作',
      buttons: [{
        text: '打开蓝牙',
        handler: () => {
          // this.openNativeSettings.open("bluetooth");
        }
      }]
    },
    "openWifi": {
      header: '手机未连接到热点,或没有开启定位服务',
      message: '请连接到热点或开启定位服务，再进行设备配置',
      buttons: [{
        text: '确认',
        handler: () => {
          // this.openNativeSettings.open("wifi");
        }
      }]
    },
    "openLocation": {
      header: '手机未打开定位服务',
      message: '本功能依赖定位服务，需开启后方可使用',
      buttons: [{
        text: '确认',
        handler: () => {
          // this.openNativeSettings.open("Location");
        }
      }]
    },
    'needPhoneNumberOrUserName': {
      message: '手机号码或用户名错误，请重新输入',
      type: 'warn'
    },
    'needValidEmail': {
      message: '请输入有效的邮箱地址',
      type: 'warn'
    },
    'needVerifyCode': {
      message: '请输入验证码',
      type: 'warn'
    },
    'codeSent': {
      message: '验证码已发送，请查收邮件',
      type: 'success'
    },
    'sendCodeFailed': {
      message: '验证码发送失败，请稍后重试',
      type: 'warn'
    },
    'sendingCode': {
      message: '正在发送验证码...',
      spinner: 'crescent'
    },
    'needPassword': {
      message: '密码格式不正确，请输入8位以上的密码',
      type: 'warn'
    },
    'needPasswordLength': {
      message: '密码过短，请输入8位以上的密码',
      type: 'warn'
    },
    'needUserNameLength': {
      message: '用户名过短，请输入6位以上的用户名',
      type: 'warn'
    },
    'userNameLengthToLong': {
      message: '用户名不能为11位纯数字',
      type: 'warn'
    },
    'newPasswordNotMatch': {
      message: '两次输入的新密码不匹配',
      type: 'warn'
    },
    // 双击退出提示
    "doubleClickExit": {
      message: '再按一次退出应用',
      type: 'warn'
    },
    "updateInstalled": {
      header: '更新完成',
      message: '感谢您使用blinker',
      buttons: ['开始使用']
    },
    "changePasswordSuccess": {
      header: '密码已变更，请重新登录',
      message: '感谢您使用blinker',
      buttons: ['开始使用']
    },
    'timeoutConnect': {
      message: '连接超时，请稍后再试',
      type: 'warn'
    },
    'timeoutLogin': {
      message: '登录超时，请稍后再试',
      type: 'warn'
    },
    'timeoutLoad': {
      message: '加载失败，请稍后再试',
      type: 'warn'
    },
    // 'tooManyComponents': {
    //   message: '组件数量超出限制，你最多能添加99个组件',
    //   duration: 3000,
    //   position: 'top'
    // },
    'notPlaced': {
      message: '没有空间添加该组件，请先删除一些组件，再尝试添加',
      type: 'warn'
    },
    'noAction': {
      header: '你没有添加设备动作',
      message: '请先添加设备动作，再点击保存',
      buttons: ['添加设备动作']
    },
    'tooMuchAction': {
      message: '一个任务最多能执行两个动作',
      type: 'warn'
    },
    'canNotBeUsed': {
      message: '当前模式下无法使用该功能',
      type: 'warn'
    },
    'canNotBeUsed2': {
      message: '当前账号无法使用该功能',
      type: 'warn'
    },
    'timingOffline': {
      header: '设备不在线',
      message: '请先上线设备，才能获取和设置定时任务',
      buttons: ['确认']
    },
    'ShortcutPinnedSuccessfully': {
      header: '添加成功',
      message: '已成功将设备添加到桌面',
      buttons: ['确认']
    },
    'ShortcutPinnedfailed': {
      header: '添加失败',
      message: '请先通过 权限设置 允许本应用创建桌面快捷方式，再进行添加',
      buttons: [{
        text: '确认',
        handler: () => {
          // this.openNativeSettings.open("application_details");
        }
      }]
    },
    'bleNeedLocation': {
      message: '使用蓝牙ble，需要先开启手机定位服务',
      type: 'warn'
    },
    'tooManyRooms': {
      message: '房间数量超出限制。 请删除一些房间，再尝试新建',
      type: 'warn'
    },
    'tooLongRoomName': {
      message: '房间名超出长度限制。 最长10个字符',
      type: 'warn'
    },
    'sameRoomName': {
      message: '这个房间已存在。 请设置一个新的房间名称，或点击已有房间进行管理',
      type: 'warn'
    },
    'tooManyScenes': {
      message: '场景数量超出限制。 请删除一些场景，再尝试新建',
      type: 'warn'
    },
    'tooLongSceneName': {
      message: '场景名超出长度限制。 最长10个字符',
      type: 'warn'
    },
    'sameSceneName': {
      message: '这个场景名已存在。 请使用其他场景名',
      type: 'warn'
    },
    'deviceShareLimit': {
      message: '一个设备最多可共享给9个用户',
      type: 'warn'
    },
    'geolocationUpdated': {
      message: '设备位置信息已更新',
      type: 'done'
    },
    'permissionDenied': {
      message: '您的账号无法使用该功能',
      type: 'warn'
    },
    'notJson': {
      message: '输入的数据，不是一个有效的JSON数据',
      type: 'error'
    }
  }


}
