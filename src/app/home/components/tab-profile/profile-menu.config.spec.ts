import { describe, expect, it } from 'vitest';

import { createProfileMenuGroups } from './profile-menu.config';
import { environment } from 'src/environments/environment';
import { cloudBetaCapabilities, localCapabilities } from 'src/environments/deployment';

const originalDeployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = originalDeployment; });

describe('profile automation entry', () => {
  it('does not invent a shared-device count when the received projection is unknown', () => {
    const translate = vi.fn((key: string) => key);
    const sharing = createProfileMenuGroups({ roomNum: 0, receivedDeviceNum: null, ownedSharedDeviceCount: null }, translate)
      .flatMap(group => group.items).find(item => item.id === 'sharing');
    expect(sharing).toMatchObject({ route: '/share-manager', value: undefined, description: undefined });
    expect(translate.mock.calls.some(([key]) => key.includes('DEVICE_COUNT'))).toBe(false);
  });
  it('groups device management and connections without burying existing support routes', () => {
    const groups = createProfileMenuGroups({ roomNum: 0, receivedDeviceNum: 0, ownedSharedDeviceCount: null }, (key, params) => `${key}:${JSON.stringify(params)}`);
    expect(groups.map(group => group.id)).toEqual(['devices', 'connections', 'support']);
    expect(groups[0].title).toBe('PROFILE.DEVICE_MANAGEMENT:undefined');
    expect(groups[0].items.map(item => item.id)).toEqual(['room', 'automation', 'sharing']);
    expect(groups[0].items[0].value).toContain('"count":0');
    expect(groups[1].title).toBe('PROFILE.CONNECTION_AND_SERVICES:undefined');
    expect(groups[1].items.map(item => item.route)).toEqual(['/self-hosted-server', '/third-party-services']);
    expect(groups[2].items.map(item => item.route)).toEqual(['/feedback', '/about', undefined]);
    expect(groups[2].items.at(-1)).toMatchObject({ id: 'logout', danger: true, showChevron: false });
  });
  it('hides closed automation while retaining non-directed sharing', () => {
    environment.deployment = cloudBetaCapabilities;
    try {
      const items = createProfileMenuGroups({ roomNum: 0, receivedDeviceNum: 0, ownedSharedDeviceCount: null }, key => key).flatMap(group => group.items);
      expect(items.some(item => item.id === 'automation')).toBe(false);
      expect(items.find(item => item.id === 'sharing')?.route).toBe('/share-manager');
    } finally { environment.deployment = localCapabilities; }
  });
  it('opens the real automation list without a legacy scene count', () => {
    const menu = createProfileMenuGroups({ roomNum: 2, receivedDeviceNum: 1, ownedSharedDeviceCount: null }, key => key);
    const automation = menu.flatMap(group => group.items).find(item => item.id === 'automation');
    expect(automation?.route).toBe('/automation-manager');
    expect(automation?.title).toBe('PROFILE.AUTOMATION');
    expect(automation?.value).toBeUndefined();
  });
  it('adds only one automation entry when automation alone is available', () => {
    environment.deployment = cloudBetaCapabilities;
    const stats = { roomNum: 2, receivedDeviceNum: 1, ownedSharedDeviceCount: null };
    const closed = createProfileMenuGroups(stats, key => key);
    environment.deployment = { ...cloudBetaCapabilities, automation: true };
    const opened = createProfileMenuGroups(stats, key => key);
    const entries = opened.flatMap(group => group.items);
    expect(entries.filter(item => item.id === 'automation')).toEqual([{
      id: 'automation', title: 'PROFILE.AUTOMATION', icon: 'fa-bullseye-pointer', route: '/automation-manager',
    }]);
    expect(opened.map(group => ({ ...group, items: group.items.filter(item => item.id !== 'automation') }))).toEqual(closed);
    expect(Object.entries(environment.deployment).filter(([, enabled]) => enabled).map(([feature]) => feature)).toEqual(['automation']);
  });
});
