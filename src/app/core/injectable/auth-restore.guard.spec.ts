import '@angular/compiler';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, GuardsCheckStart, Router, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject, filter, firstValueFrom } from 'rxjs';
import { routes } from '../../app.routes';
import { KeyDeviceGuidePage } from '../../sections/guide/key-device/key-device.page';
import { DataService } from '../services/data.service';
import { waitForAuthRestore } from './auth-restore.guard';

describe('cold start on a device enrollment link', () => {
  it('waits only on pages that immediately check the account on entry', () => {
    expect(routes.filter(route => route.canActivate?.includes(waitForAuthRestore)).map(route => route.path))
      .toEqual([
        'legacy-device-migration', 'legacy-device-migration/:collection/:sourceId',
        'guide/ble', 'guide/key', 'device/:id/gateway-enrollment',
      ]);
  });

  it.each([true, false])('delays guide entry until storage settles (logged in = %s)', async loggedIn => {
    const data = {
      auth: null as { accessToken: string } | null, sessionEpoch: 0,
      authRestoreCompleted: new BehaviorSubject(false), authDataChanged: new Subject<void>(),
    };
    const { path, canActivate } = routes.find(route => route.path === 'guide/key')!;
    TestBed.configureTestingModule({ providers: [
      { provide: DataService, useValue: data },
      provideRouter([{ path, canActivate, children: [] }]),
    ] });
    const router = TestBed.inject(Router);
    const started = firstValueFrom(router.events.pipe(filter(event => event instanceof GuardsCheckStart)));
    const navigateRoot = vi.fn();
    const enter = vi.fn(async () => {
      const page = new KeyDeviceGuidePage(
        data as unknown as DataService, {} as never, {} as never, { navigateRoot } as never,
        {} as never, {} as never, {} as never, router.routerState.root.firstChild as ActivatedRoute, {} as never,
      );
      try { await page.ionViewWillEnter(); } finally { page.ngOnDestroy(); }
    });
    const entering = router.navigateByUrl('/guide/key').then(ok => ok && enter());
    await started;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(enter).not.toHaveBeenCalled();
    if (loggedIn) data.auth = { accessToken: 'fixture' };
    data.authRestoreCompleted.next(true);
    await entering;
    expect(enter).toHaveBeenCalledOnce();
    if (loggedIn) expect(navigateRoot).not.toHaveBeenCalled();
    else expect(navigateRoot).toHaveBeenCalledWith('/login');
  });
});
