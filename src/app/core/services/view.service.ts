import { parseConsoleLink } from './device-console.service';
import { Injectable, NgZone } from "@angular/core";

import {
  ActionSheetController,
  MenuController,
  ModalController,
  NavController,
  Platform,
} from "@ionic/angular/standalone";

import { PlatformLocation } from "@angular/common";
import { Router } from "@angular/router";
import { App } from "@capacitor/app";

import {
  Capacitor,
  registerPlugin,
  SystemBars,
  SystemBarsStyle,
  SystemBarType,
} from "@capacitor/core";

// import { ScreenOrientation,OrientationType } from '@capacitor/screen-orientation';
import { AndroidShortcuts } from "capacitor-android-shortcuts";

import {
  parseDeviceDeepLink,
  parseShortcutDeviceId,
} from "./device-deep-link";

import { parseMessageDeepLink } from "./message-deep-link";
// The screen guard is loaded only by the QA entry. Release still type-checks
// the optional notification wake hook, without importing its implementation.
import type {} from "../../../compat/lab-screen-guard";
import { parseShareInvitation } from "../device-v2/sharing/invitation-link";
import { DeviceV2ShareInvitationService } from "./device-v2-share-invitation.service";
import { NtfyService } from "./ntfy.service";
import { AuthService, GITHUB_CALLBACK_URL } from "./auth.service";
import { captureAuthSessionScope, isAuthSessionScopeCurrent } from "./auth-session-scope";
import { returnAfterLogin } from "./login-return";
import { UserService } from "./user.service";
import { DataService } from "./data.service";
import { NoticeService } from "./notice.service";

import {
  AppTheme,
  applyThemeToDocument,
  readStoredTheme,
  saveTheme,
} from "../theme/theme";

interface AndroidStatusBar {
  setTheme(options: { dark: boolean }): Promise<void>;
}

@Injectable({
  providedIn: "root",
})

export class ViewService {
  private notificationAttempt = 0;
  private activeTheme: AppTheme = "light";
  private systemBarsTail: Promise<void> = Promise.resolve();
  private observingSystemBars = false;
  private androidStatusBar?: AndroidStatusBar;
  viewMode = "home";
  swipeEnable = true;
  menuSwipeEnable = false;
  devicePageIsRoot = false;

  get isIos() {
    return this.platform.is("ios");
  }

  get keyboardHeight() {
    let val = localStorage.getItem("keyboardHeight");

    if (val == null) return 0;

    return JSON.parse(localStorage.getItem("keyboardHeight"));
  }

  constructor(
    private actionSheetController: ActionSheetController,
    private navCtrl: NavController,
    private platform: Platform,
    private platformLocation: PlatformLocation,
    private menu: MenuController,
    private router: Router,
    private modalCtrl: ModalController,
    private ngzone: NgZone,
    private authService: AuthService,
    private userService: UserService,
    private noticeService: NoticeService,
    private shareInvitation: DeviceV2ShareInvitationService,
    private ntfyService: NtfyService,
    private dataService: DataService,
  ) {
    this.initializeTheme();
  }

  async init(launch?: { url?: string }) {
    this.observeSystemBars();
    this.listenBackButton();
    this.checkShortcut(launch);
    // ScreenOrientation.lock({ type: OrientationType.Portrait });
    this.getStatusBarHeight();
  }

  get theme(): AppTheme {
    return this.activeTheme;
  }

  get themeToggle(): boolean {
    return this.activeTheme === "dark";
  }

  initializeTheme(): void {
    this.applyTheme(readStoredTheme());
  }

  setTheme(theme: AppTheme): void {
    this.applyTheme(theme);
    saveTheme(theme);
  }

  initializeDarkTheme(isDark: boolean): void {
    this.setTheme(isDark ? "dark" : "light");
  }

  toggleDarkTheme(shouldAdd: boolean): void {
    this.setTheme(shouldAdd ? "dark" : "light");
  }

  private applyTheme(theme: AppTheme): void {
    this.activeTheme = theme;

    applyThemeToDocument(theme);

    this.refreshSystemBars();
  }

  private refreshSystemBars(): void {
    if (!this.platform.is('hybrid')) return;
    // Native calls can settle out of order. Always apply the latest App theme
    // through one queue, independently of an individual device panel skin.
    this.systemBarsTail = this.systemBarsTail.catch(() => undefined).then(async () => {
      const dark = this.activeTheme === 'dark';
      if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('BlinkerStatusBar')) {
        try {
          // First change both together. Setting just the icons over the previous
          // backdrop, even for one bridge round trip, can hide the clock.
          this.androidStatusBar ??= registerPlugin<AndroidStatusBar>('BlinkerStatusBar');
          await this.androidStatusBar.setTheme({ dark });
        } catch {
          // The built-in style is still available if the native window detached.
        }
        if (dark !== (this.activeTheme === 'dark')) return;
      }
      // Keep Capacitor's remembered style in sync for configuration changes.
      await SystemBars.setStyle({ bar: SystemBarType.StatusBar,
        style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light });
    }).catch(() => undefined);
  }

  private observeSystemBars(): void {
    if (!this.platform.is('hybrid') || this.observingSystemBars) return;
    this.observingSystemBars = true;
    void App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) this.refreshSystemBars();
    }).catch(() => { this.observingSystemBars = false; });
    this.refreshSystemBars();
  }

  listenBackButton() {
    // Ionic overlays (100) and menus (99) must close before page navigation.
    // Keep our existing navigation policy just above Ionic's default pop (0).
    this.platform.backButton.subscribeWithPriority(1, async () => {
      if (typeof await this.modalCtrl.getTop() != "undefined") {
        console.log("close modal");
        this.modalCtrl.dismiss();
      } else if (
        this.menuSwipeEnable &&
        this.platformLocation.pathname.indexOf("/view") > -1
      ) {
        console.log("close menu");
        this.menu.close();
      } else if (this.platformLocation.pathname.indexOf("/view") > -1) {
        App.minimizeApp();
      } else if (
        this.devicePageIsRoot &&
        this.platformLocation.pathname.indexOf("/device/") > -1
      ) {
        App.minimizeApp();
      } else {
        this.navCtrl.pop();
      }
    });
  }

  disableSwipeBack() {
    setTimeout(() => {
      this.swipeEnable = false;
    });
  }

  enableSwipeBack() {
    setTimeout(() => {
      this.swipeEnable = true;
    });
  }

  disableMenuSwipe() {
    this.menuSwipeEnable = false;
  }

  enableMenuSwipe() {
    this.menuSwipeEnable = true;
  }

  async changeView() {
    const actionSheet = await this.actionSheetController.create({
      header: "视图模式切换",
      buttons: [{
        text: "常规视图",
        handler: () => {
          this.viewMode = "home";

          this.navCtrl.navigateRoot("/view/home");
        },
      }
      ],
    });

    await actionSheet.present();
  }

  // Route shortcuts, app links and native notification taps through validated inputs.
  checkShortcut(launch?: { url?: string }) {
    this.ntfyService.notificationActions$.subscribe(messageId => {
      // The native tap is explicit user input outside the WebView. Background
      // deliveries and inbox refreshes must leave the idle screen alone.
      window.dispatchEvent(new Event('blinker-notification-tap'));
      const attempt = ++this.notificationAttempt;
      const sameDetail = () => {
        const url = this.router.url;
        if (!url) return true;
        if (!/^\/message\/?(?:[?#]|$)/.test(url)) return false;
        const query = url.split('#', 1)[0].split('?')[1] ?? '';
        return new URLSearchParams(query).get('messageId') === messageId;
      };
      const current = 'notificationTapGuard' in this.ntfyService
        && typeof this.ntfyService.notificationTapGuard === 'function'
        ? this.ntfyService.notificationTapGuard() : undefined;
      if (current) this.noticeService.dismissMessageRetry();
      const opened = this.openMessageFromLink(messageId);
      if ('trackNotificationNavigation' in this.ntfyService
        && typeof this.ntfyService.trackNotificationNavigation === 'function') {
        // iOS can release its reservation and receive another tap.
        this.ntfyService.trackNotificationNavigation(messageId, opened, sameDetail);
      } else if (current) {
        // Android already consumed the tap. Never repeat a cancelled route
        // automatically or allow an old button to act on a different inbox.
        const valid = () => attempt === this.notificationAttempt && current() && !sameDetail();
        void opened.then(success => {
          if (success || !valid()) return;
          return this.noticeService.offerMessageRetry(valid, () => {
            if (!valid()) return;
            this.notificationAttempt++;
            void this.openMessageFromLink(messageId);
          });
        }).catch(() => undefined);
      }
    });

    void AndroidShortcuts.addListener("shortcut", (response) => {
      const deviceId = parseShortcutDeviceId(response.data, response.id);

      if (deviceId) this.openDeviceFromLink(deviceId);
    }).catch((error) => {
      console.warn("Unable to listen for Android shortcuts", error);
    });

    void App.addListener("appUrlOpen", ({ url }) => {
      this.openAppLink(url);
    }).catch((error) => {
      console.warn("Unable to listen for app links", error);
    });

    const initialLink = launch ? Promise.resolve(launch) : App.getLaunchUrl();
    void initialLink
      .then((initial) => {
        this.openAppLink(initial?.url);
      })
      .catch((error) => {
        console.warn("Unable to read the app launch URL", error);
      });
  }

  private openAppLink(url?: string): void {
    if (url?.startsWith(GITHUB_CALLBACK_URL + "?")) {
      const login = this.authService.completeGithubLogin(url);
      if (login) void this.ngzone.run(async () => {
        try {
          const scope = captureAuthSessionScope();
          // The exchange can finish while the loading overlay is still opening.
          // Capture its session then, before a later login can take its place.
          const [{ result, epoch, account }] = await Promise.all([
            login.then(result => ({ result, epoch: this.dataService.sessionEpoch, account: this.dataService.auth?.uuid })),
            this.noticeService.showLoading("login"),
          ]);
          // Return targets come from the existing login page, never from the OAuth callback.
          const path = this.router.url;
          const params = /^\/login(?:[?#]|$)/.test(path) ? this.router.parseUrl(path).queryParamMap : undefined;
          if (result === "success") {
            // New GitHub grants have no UUID until /me resolves it. A renewed
            // session keeps its epoch and any previously resolved identity.
            const current = () => this.dataService.sessionEpoch === epoch && this.authService.isLogin()
              && isAuthSessionScopeCurrent(scope) && (!account || this.dataService.auth?.uuid === account);
            if (!current()) return;
            await this.userService.getAllInfo();
            if (current() && this.dataService.auth?.uuid?.trim()) {
              await returnAfterLogin(this.navCtrl, params, this.shareInvitation.hasPending);
            }
          } else if (result === "needs_wechat_bind") {
            if (!params) await this.navCtrl.navigateRoot("/login");
            await this.noticeService.showToast("githubNeedsWechat");
          } else if (result === "failed") {
            await this.noticeService.showToast("githubLoginFailed");
          }
        } catch {
          await this.noticeService.showToast("githubLoginFailed");
        } finally {
          await this.noticeService.hideLoading();
        }
      });
      return;
    }

    const consoleToken = parseConsoleLink(url);

    if (consoleToken) {
      this.ngzone.run(() => void this.router.navigate(['/s', consoleToken], { replaceUrl: true }));

      return;
    }

    if (url?.startsWith('diandeng://share/') && parseShareInvitation(url)) {
      void this.ngzone.run(async () => {
        // A dirty editor can veto navigation. Only the receiving page starts
        // the preview, and a cancelled transition retires only its own proof.
        const abandon = this.shareInvitation.preparePastedInvitation(url, 'native');
        if (!abandon) return;
        if (/^\/share-invitation\/?(?:[?#]|$)/.test(this.router.url)) {
          await this.shareInvitation.refresh();
          return;
        }
        let opened = false;
        try {
          opened = await this.router.navigate(['/share-invitation'], { replaceUrl: true });
        } catch { /* Leave the current route in place. */ }
        finally { if (!opened) abandon(); }
      });

      return;
    }

    const message = parseMessageDeepLink(url);

    if (message) {
      void this.openMessageFromLink(message.messageId);

      return;
    }

    const deviceId = parseDeviceDeepLink(url);

    if (deviceId) this.openDeviceFromLink(deviceId);
  }

  private openDeviceFromLink(deviceId: string): void {
    this.ngzone.run(() => {
      this.devicePageIsRoot = true;

      void this.router.navigate(["/device", deviceId], { replaceUrl: true });
    });
  }

  private async openMessageFromLink(messageId: string | null): Promise<boolean> {
    try {
      return await this.ngzone.run(() => this.router.navigate(["/message"], {
        queryParams: messageId ? { messageId } : undefined,
        replaceUrl: true,
      }));
    } catch {
      return false;
    }
  }

  statusBarHeight = 0;

  async getStatusBarHeight() {
    const tempElement = document.createElement('div');

    tempElement.style.position = 'fixed';
    tempElement.style.paddingTop = 'var(--ion-safe-area-top, 0px)';
    tempElement.style.visibility = 'hidden';

    document.body.appendChild(tempElement);

    const statusBarHeight = parseFloat(getComputedStyle(tempElement).paddingTop) || 0;

    document.body.removeChild(tempElement);

    this.statusBarHeight = statusBarHeight;

    console.log("Status Bar Height:", this.statusBarHeight);
  }

  listenKeyboardShow;
  listenKeyboardHide;

  listenKeyboard() {
    // this.listenKeyboardShow = this.renderer.listen('window', 'native.keyboardshow', e => {
    //   // this.keyboardHeight = e.keyboardHeight
    //   localStorage.setItem('keyboardHeight', JSON.stringify(e.keyboardHeight))
    // });
  }

  unlistenKeyboard() {
    // if (typeof (this.listenKeyboardShow) === 'function') this.listenKeyboardShow();
  }
}
