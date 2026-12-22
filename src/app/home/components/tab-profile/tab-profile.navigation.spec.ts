import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NavigationEnd, provideRouter, RouteReuseStrategy, Router } from '@angular/router';
import {
  IonApp, IonicRouteStrategy, IonRouterOutlet, NavController, provideIonicAngular,
} from '@ionic/angular/standalone';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, filter, firstValueFrom, Subject, take, timeout } from 'rxjs';
import { routes } from '../../../app.routes';
import { API } from '../../../configs/api.config';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { AuthService } from '../../../core/services/auth.service';
import { DataService } from '../../../core/services/data.service';
import { UpdateService } from '../../../core/services/update.service';
import { UserService } from '../../../core/services/user.service';
import { ViewService } from '../../../core/services/view.service';
import { MessageService } from '../../../sections/message/message.service';
import { TabProfileComponent } from './tab-profile';

@Component({
  standalone: true,
  imports: [IonApp, IonRouterOutlet],
  template: '<ion-app><ion-router-outlet [animated]="false" /></ion-app>',
})
class ProfileNavigationHostComponent {}

@Component({ standalone: true, template: '<p>Share manager test page</p>' })
class ShareManagerStubComponent {}

describe('owner share count in the Ionic Profile route', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('refreshes the cached profile after returning from the sharing page or the background', async () => {
    const active = new BehaviorSubject(true);
    const data = {
      auth: { uuid: 'owner', accessToken: 'fixture' },
      authDataChanged: new Subject<void>(),
      userDataLoader: new BehaviorSubject(true),
      sessionEpoch: 1,
      user: { id: 'owner', username: 'Owner', phone: '13812345678', subscriptionPlan: null, entitlements: {} },
      ownedDeviceCount: 1,
      share: { received: [] },
      userDataLoader: new BehaviorSubject(true),
      userLoadError: new BehaviorSubject(null),
      deviceLoadError: new BehaviorSubject(null),
      configLoadError: new BehaviorSubject(null),
    };
    await TestBed.configureTestingModule({
      imports: [ProfileNavigationHostComponent],
      providers: [
        provideRouter([routes.find(route => route.path === 'home')!, {
          path: 'share-manager', component: ShareManagerStubComponent,
        }]),
        provideIonicAngular({ animated: false }),
        { provide: RouteReuseStrategy, useClass: IonicRouteStrategy },
        provideTranslateService(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AppVisibilityService, useValue: { active } },
        { provide: DataService, useValue: data },
        { provide: ViewService, useValue: { disableMenuSwipe: vi.fn() } },
        { provide: UpdateService, useValue: {} },
        { provide: AuthService, useValue: {} },
        { provide: UserService, useValue: {} },
        { provide: MessageService, useValue: { unreadTotal: 0, init: () => Promise.resolve() } },
      ],
    }).compileComponents();
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('zh-profile', { PROFILE: {
      DEVICE_SHARING: '设备共享',
      OWNED_SHARED_DEVICE_COUNT: '已共享 {{count}} 台设备',
      RECEIVED_DEVICE_COUNT: '收到 {{count}} 台设备',
    } });
    translate.use('zh-profile');

    const fixture = TestBed.createComponent(ProfileNavigationHostComponent);
    fixture.autoDetectChanges();
    const outlet = fixture.debugElement.query(By.directive(IonRouterOutlet)).componentInstance as IonRouterOutlet;
    // Ionic detaches and reattaches cached views outside Angular's stability tracking.
    const nextStackChange = () => firstValueFrom(outlet.stackDidChange.pipe(take(1), timeout(5000)));
    const stacked = nextStackChange();
    const router = TestBed.inject(Router);
    const http = TestBed.inject(HttpTestingController);
    const nav = TestBed.inject(NavController);
    await router.navigateByUrl('/home/profile');
    await stacked;
    const respond = (count: number) => http.expectOne({ method: 'GET', url: API.DEVICE_V2.SHARE_SUMMARY })
      .flush({ status: 200, data: { ownedSharedDeviceCount: count } });
    respond(0);
    await fixture.whenStable();

    const profile = () => fixture.debugElement.query(By.directive(TabProfileComponent));
    const instance = profile().componentInstance;
    expect(profile().nativeElement.querySelector('.account-contact')?.textContent).toContain('•••• 5678');
    expect(profile().nativeElement.textContent).not.toContain('13812345678');
    const sharingRow = () => Array.from((profile().nativeElement as HTMLElement)
      .querySelectorAll<HTMLButtonElement>('.menu-row'))
      .find(button => button.querySelector('.menu-title')?.textContent?.trim() === '设备共享')!;
    const expectCounts = (owned: number) => {
      expect(sharingRow().querySelector('.menu-description')?.textContent?.trim()).toBe(`已共享 ${owned} 台设备`);
      expect(sharingRow().querySelector('.menu-value')?.textContent?.trim()).toBe('收到 0 台设备');
    };

    expectCounts(0);
    for (const count of [1, 0]) {
      const opened = firstValueFrom(router.events.pipe(
        filter(event => event instanceof NavigationEnd && event.urlAfterRedirects === '/share-manager'),
        take(1),
        timeout(5000),
      ));
      const displayed = nextStackChange();
      sharingRow().click();
      await Promise.all([opened, displayed]);
      await fixture.whenStable();
      expect(outlet.component).toBeInstanceOf(ShareManagerStubComponent);
      http.expectNone(API.DEVICE_V2.SHARE_SUMMARY);

      const restored = nextStackChange();
      await nav.navigateBack('/home/profile');
      await restored;
      respond(count);
      await fixture.whenStable();
      expect(profile().componentInstance).toBe(instance);
      expectCounts(count);
    }

    active.next(false);
    http.expectNone(API.DEVICE_V2.SHARE_SUMMARY);
    active.next(true);
    respond(1);
    await fixture.whenStable();
    expect(router.url).toBe('/home/profile');
    expect(profile().componentInstance).toBe(instance);
    expectCounts(1);

    active.next(false);
    active.next(true);
    const interrupted = http.expectOne({ method: 'GET', url: API.DEVICE_V2.SHARE_SUMMARY });
    active.next(false);
    expect(interrupted.cancelled).toBe(true);
    active.next(true);
    respond(0);
    active.next(true);
    await fixture.whenStable();
    expectCounts(0);
    http.verify();
  }, 20000);
});
