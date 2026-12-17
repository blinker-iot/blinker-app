import type { ParamMap } from '@angular/router';
import type { NavController } from '@ionic/angular/standalone';
import { isServiceRegion } from '../../configs/service-region.config';
import { parseShareInvitation } from '../device-v2/sharing/invitation-link';
import { parseConsoleLink } from './device-console.service';

export function returnAfterLogin(
  navCtrl: NavController,
  params: Pick<ParamMap, 'get'> | undefined,
  hasPending: boolean,
): Promise<boolean> {
  const token = parseConsoleLink('diandeng://console/' + params?.get('returnConsole'));
  const region = params?.get('returnConsoleRegion');
  const invitation = parseShareInvitation(params?.get('returnInvitation'));
  const sharing = params?.get('returnSharing') === '1';
  const target = token ? '/s/' + token : invitation ? '/share-invitation/' + invitation
    : hasPending ? '/share-invitation' : sharing ? '/share-manager' : '/';
  if (token && isServiceRegion(region)) {
    return navCtrl.navigateRoot(target, { queryParams: { region } });
  }
  return navCtrl.navigateRoot(target);
}
