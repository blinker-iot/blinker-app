import { ChangeDetectionStrategy, Component } from '@angular/core';

import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { environment } from 'src/environments/environment';

import {
  MenuListComponent,
  MenuListItem,
} from '../../core/components/menu-list/menu-list';

@Component({
  selector: 'app-device-guide',
  templateUrl: './guide.page.html',
  styleUrls: ['./guide.page.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonTitle,
    IonToolbar,
    TranslatePipe,
    MenuListComponent,
  ],
})

export class GuidePage {
  constructor(
    private navController: NavController,
    private translate: TranslateService,
  ) {}

  get methodItems(): readonly MenuListItem[] {
    const items: MenuListItem[] = [
      {
        id: 'key',
        icon: 'fa-key',
        iconColor: 'var(--ion-color-warning)',
        title: this.translate.instant('DEVICE_GUIDE.KEY_METHOD_TITLE'),
        description: this.translate.instant(
          'DEVICE_GUIDE.KEY_METHOD_DESCRIPTION'
        ),
        route: '/guide/key',
      },
      {
        id: 'wifi',
        icon: 'fa-wifi',
        iconColor: 'var(--ion-color-primary)',
        title: this.translate.instant('DEVICE_GUIDE.WIFI_TITLE'),
        description: this.translate.instant('DEVICE_GUIDE.WIFI_DESCRIPTION'),
        route: '/guide/wifi',
      },
      {
        id: 'ble',
        icon: 'fa-bluetooth',
        iconColor: 'var(--ion-color-secondary)',
        title: this.translate.instant('DEVICE_GUIDE.BLE_TITLE'),
        description: this.translate.instant('DEVICE_GUIDE.BLE_DESCRIPTION'),
        route: '/guide/ble',
      },
    ];
    return environment.deployment.directAccess ? items : items.filter(item => item.id === 'key');
  }

  async selectMethod(method: MenuListItem): Promise<void> {
    if (!method.route || !this.methodItems.some(item => item.id === method.id && item.route === method.route)) return;

    await this.navController.navigateForward(method.route);
  }

  readonly migrationItems: readonly MenuListItem[] = [];
}
