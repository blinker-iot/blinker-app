import { environment } from '../../environments/environment';
import { isLogicalDeviceReferenceId } from '../core/protocol/device-v2/logical-device-reference';
import { registrationDirectoryEnabled } from './android-lab';

const GATEWAY_BASE_URL = environment.gatewayBaseUrl.replace(/\/$/, '');
const API_V1_URL = GATEWAY_BASE_URL + '/api/v1';
const API_V2_URL = GATEWAY_BASE_URL + '/api/v2';

const deviceKeyV2Url = (logicalDeviceId: string) =>
  API_V2_URL + '/devices/' + encodeURIComponent(logicalDeviceId);

export const API = {
  BASE_URL: GATEWAY_BASE_URL,
  CONSOLE_LINK_RESOLVE: API_V2_URL + '/console-links:resolve',
  CONSOLE_VIEW_SESSIONS: API_V2_URL + "/console-view-sessions",
  DEVICE_PANEL: (panelId: string) => API_V2_URL + '/device-panels/' + encodeURIComponent(panelId),
  INTERFACE_REFINE: API_V1_URL + '/interface/refine',
  INTERFACE_WORKFLOW: API_V1_URL + '/interface/workflow',
  INTERFACE_GENERATE: API_V1_URL + '/interface/generate',
  CREDITS_ME: API_V1_URL + '/credits/me',
  LOGIN: API_V1_URL + '/user/login',
  REGISTER: API_V1_URL + '/web/register',
  RETRIEVE: API_V1_URL + '/web/password',
  SMSCODE: API_V1_URL + '/web/sms',
  AUTH: {
    LOGIN: API_V1_URL + '/user/login',
    REGISTER: API_V1_URL + '/user/register',
    RETRIEVE: API_V1_URL + '/user/password/reset',
    SMSCODE: API_V1_URL + '/user/smscode',
    CHECK: API_V1_URL + '/user/token/check',
    GITHUB_START: API_V1_URL + '/auth/github/start',
    GITHUB_LOGIN: API_V1_URL + '/auth/github/login',
    WECHAT_LOGIN: API_V1_URL + '/user/oauth/wechat',
    ALTCHA_CHALLENGE: API_V1_URL + '/auth/altcha/challenge',
    PHONE_CODE: API_V1_URL + '/auth/phone/code',
    PHONE_LOGIN: API_V1_URL + '/auth/phone/login',
    PHONE_COMPLETE: API_V1_URL + '/auth/phone/complete',
    EMAIL_CODE: API_V1_URL + '/auth/email/code',
    EMAIL_LOGIN: API_V1_URL + '/auth/email/login',
    EMAIL_CHANGE_CODE: API_V1_URL + '/auth/me/send-email-change-code',
    EMAIL_CHANGE: API_V1_URL + '/auth/me/change-email',
    WECHAT_MOBILE_START: API_V1_URL + '/auth/wechat/mobile/start',
    WECHAT_MOBILE_LOGIN: API_V1_URL + '/auth/wechat/mobile/login',
    WECHAT_MOBILE_BIND: API_V1_URL + '/auth/wechat/mobile/bind',
    WECHAT_MOBILE_COMPLETE: API_V1_URL + '/auth/wechat/mobile/complete',
    ME: API_V1_URL + '/auth/me',
    REFRESH: API_V1_URL + '/auth/refresh',
    LOGOUT: API_V1_URL + '/auth/logout',
  },
  ACCOUNT: {
    ROOT: API_V1_URL + '/account',
    CONNECTION: API_V2_URL + '/account/connection',
    REGIONS: API_V2_URL + '/account/regions',
    LEGACY_IMPORTS: API_V2_URL + '/account/legacy-imports',
    SELF_HOSTED_SERVER: API_V2_URL + '/account/self-hosted-server',
    SELF_HOSTED_MIGRATION: API_V2_URL + '/account/self-hosted-server/migration',
  },
  AUTOMATION: {
    LIST: API_V2_URL + '/automations',
    RULE: (ruleId: string) => API_V2_URL + '/automations/' + encodeURIComponent(ruleId),
  },
  MAPS: {
    CONFIG: API_V2_URL + '/maps/config',
    TILE: (layer: 'base' | 'annotation', z: number, x: number, y: number) =>
      `${API_V2_URL}/maps/tiles/${layer}/${z}/${x}/${y}`,
  },
  DEVICE_V2: {
    LIST: API_V2_URL + '/devices',
    CREATE: API_V2_URL + '/devices',
    INSTALL_STATUS: API_V2_URL + '/devices:install-status',
    RESOLVE_INSTANCE: API_V2_URL + '/devices:resolve-instance',
    ENABLE_CLOUD: API_V2_URL + '/devices:enable-cloud',
    DETAIL: deviceKeyV2Url,
    DISPLAY_METADATA: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/display-metadata',
    LOCATION: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/location',
    LOCATION_LATEST: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/location/latest',
    LOCATION_LEASE: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/location/lease',
    LOCATION_NETWORK: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/location/network',
    ACTIVITY: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/activity',
    STATE_HISTORY: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/state-history',
    PERIODIC_HISTORY: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/periodic-history',
    PERIODIC_HISTORY_POLICY: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/periodic-history-policy',
    TASKS: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/tasks:execute',
    TASK_SNAPSHOT: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/tasks:snapshot',
    TASK_BOOTSTRAP_STATUS: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/tasks:admin-ble-bootstrap-status',
    MANIFEST: (id: string) => deviceKeyV2Url(id) + '/manifest',
    STATE: (id: string) => deviceKeyV2Url(id) + '/state',
    CONSOLE: (id: string) => deviceKeyV2Url(id) + "/console",
    CONSOLE_LINK: (id: string) => deviceKeyV2Url(id) + "/console-link",
    DIRECT_ADMIN: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/direct-access/admin',
    ORIGINAL_ADMIN: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/direct-admin:bootstrap',
    LOCAL_ACCESS: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/local-access',
    REVEAL: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/device-key:reveal',
    ROTATE: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/device-key:rotate',
    PAGE_LAYOUT: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/page-layout',
    UI_CONFIG: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/ui-config',
    SHARE_INVITATIONS: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/share-invitations',
    SHARE_INVITATION: (logicalDeviceId: string, invitationId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/share-invitations/'
        + encodeURIComponent(invitationId),
    SHARES: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/shares',
    SHARE: (logicalDeviceId: string, shareId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/shares/' + encodeURIComponent(shareId),
    ACCEPT_SHARE: API_V2_URL + '/share-invitations:accept',
    PREVIEW_SHARE: API_V2_URL + '/share-invitations:preview',
    DECLINE_SHARE: API_V2_URL + '/share-invitations:decline',
    INVITATION_INBOX: API_V2_URL + '/share-invitations/received',
    SHARE_SUMMARY: API_V2_URL + '/shares/summary',
    RECEIVED_SHARES: API_V2_URL + '/shares/received',
    RECEIVED_SHARE: (logicalDeviceId: string, shareId: string) =>
      API_V2_URL + '/shares/received/' + encodeURIComponent(logicalDeviceId) + '/' + encodeURIComponent(shareId),
    BLE_ENROLLMENT_INTENTS: API_V2_URL + '/ble-enrollment/intents',
    BLE_ENROLLMENT_COMMIT: (intentId: string) =>
      API_V2_URL + '/ble-enrollment/intents/' + encodeURIComponent(intentId) + '/commit',
    BLE_ENROLLMENT_CANCEL: (intentId: string) =>
      API_V2_URL + '/ble-enrollment/intents/' + encodeURIComponent(intentId) + '/cancel',
    ACCESS_REGISTRATION_INTENTS: API_V2_URL + '/access-registrations/intents',
    ACCESS_REGISTRATION_INTENT: (intentId: string) => API_V2_URL + '/access-registrations/intents/' + encodeURIComponent(intentId),
    ACCESS_REGISTRATION_COMMIT: (intentId: string) => API_V2_URL + '/access-registrations/intents/' + encodeURIComponent(intentId) + '/commit',
    ACCESS_REGISTRATION_CANCEL: (intentId: string) => API_V2_URL + '/access-registrations/intents/' + encodeURIComponent(intentId) + '/cancel',
    ACCESS_REGISTRATION_PRESENCE: (logicalDeviceId: string) => API_V2_URL + '/access-registrations/presence/' + encodeURIComponent(logicalDeviceId),
    REGISTRATION_BINDING: (logicalDeviceId: string) => deviceKeyV2Url(logicalDeviceId) + '/registration-binding',
    EDGE_GATEWAY_ATTACHMENTS: API_V2_URL + '/edge-gateway/attachments',
    EDGE_GATEWAY_ATTACHMENT: (operationId: string) =>
      API_V2_URL + '/edge-gateway/attachments/' + encodeURIComponent(operationId),
    EDGE_GATEWAY_PERMIT_JOINS: API_V2_URL + '/edge-gateway/permit-joins',
    EDGE_GATEWAY_PERMIT_JOIN: (operationId: string) =>
      API_V2_URL + '/edge-gateway/permit-joins/' + encodeURIComponent(operationId),
    PRESENCE_KEY: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/presence-key',
    ALLOCATE_PRESENCE_KEY: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/presence-key:allocate',
    ROTATE_PRESENCE_KEY: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/presence-key:rotate',
    SYNC_PRESENCE_KEY: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/presence-key:sync',
    CONFIRM_PRESENCE_KEY: (logicalDeviceId: string) =>
      deviceKeyV2Url(logicalDeviceId) + '/presence-key:confirm',
  },
  DEVICE: {
    NEW_VERSION: API_V1_URL + '/user/device/ota/get',
    OTA_STATE: API_V1_URL + '/user/device/ota/upgrade_status',
    TIME_SERIES_DATA: API_V1_URL + '/user/device/pull_cloudStorage/',
    LOAD_CONFIG: API_V1_URL + '/user/device/config/load',
    SAVE_CONFIG: API_V1_URL + '/user/device/config/save',
  },
  FEEDBACK: {
    DIAGNOSTICS_CAPABILITIES: API_V1_URL + '/feedback/diagnostics-capabilities',
    SUBMIT: API_V1_URL + '/feedback/submit',
    UPLOAD_IMAGE: API_V1_URL + '/feedback/upload-image',
  },
  USER: {
    INFO: API_V1_URL + '/user/profile/get',
    SAVE_CONFIG: API_V1_URL + '/user/config/save',
    AVATAR: GATEWAY_BASE_URL + '/avatar',
    // The managed Gateway does not currently expose profile/avatar mutation.
    UPLOAD_AVATAR: '',
    CHANGE_PASSWORD: API_V1_URL + '/user/password/change',
    CHANGE_PROFILE: API_V1_URL + '/user/profile/modify',
    CANCEL_ACCOUNT: API_V1_URL + '/user/cancel',
  },
  MESSAGE: {
    COLLECTION: API_V2_URL + '/messages',
    UNREAD_SUMMARY: API_V2_URL + '/messages/unread-summary',
    MARK_ALL_READ: API_V2_URL + '/messages:mark-all-read',
    DETAIL: (messageId: string) =>
      API_V2_URL + '/messages/' + encodeURIComponent(messageId),
    READ: (messageId: string) =>
      API_V2_URL + '/messages/' + encodeURIComponent(messageId) + ':read',
  },
  NOTIFICATION_INSTALLATIONS: {
    COLLECTION: API_V2_URL + '/notification-installations',
    DETAIL: (installationId: string) =>
      API_V2_URL + '/notification-installations/'
        + encodeURIComponent(installationId),
  },
} as const;

export function isGatewayUrl(url: string): boolean {
  return url === API.CONSOLE_LINK_RESOLVE
    || url === API.CONSOLE_VIEW_SESSIONS
    || url.startsWith(API.CONSOLE_VIEW_SESSIONS + "/")
    || url === API.INTERFACE_REFINE
    || url.startsWith(API_V2_URL + '/device-panels/')
    || url === API.INTERFACE_WORKFLOW
    || url === API.INTERFACE_GENERATE
    || url === API.CREDITS_ME
    || url.startsWith(API_V1_URL + '/auth/')
    || url === API_V1_URL + '/account'
    || url.startsWith(API_V1_URL + '/account/')
    || url === API_V2_URL + '/account/connection'
    || url === API.ACCOUNT.REGIONS
    || url === API.ACCOUNT.LEGACY_IMPORTS
    || (url.startsWith(API.ACCOUNT.LEGACY_IMPORTS + '/')
      && /^\/(?:preview|sync|(?:devices|diy_devices)\/[0-9a-f]{24})$/.test(url.slice(API.ACCOUNT.LEGACY_IMPORTS.length)))
    || url === API.ACCOUNT.SELF_HOSTED_SERVER
    || url === API.ACCOUNT.SELF_HOSTED_MIGRATION
    || url === API.ACCOUNT.SELF_HOSTED_MIGRATION + '/preview'
    || (url.startsWith(API.ACCOUNT.SELF_HOSTED_MIGRATION + '/')
      && /^\/[1-9]\d*\/cleanup(?:\/preview)?$/.test(url.slice(API.ACCOUNT.SELF_HOSTED_MIGRATION.length)))
    || url.startsWith(API_V1_URL + '/feedback/')
    || url === API.DEVICE_V2.ACCEPT_SHARE
    || url === API.DEVICE_V2.PREVIEW_SHARE
    || url === API.DEVICE_V2.DECLINE_SHARE
    || url === API.DEVICE_V2.INVITATION_INBOX
    || url === API.DEVICE_V2.SHARE_SUMMARY
    || url === API.DEVICE_V2.RECEIVED_SHARES
    || url.startsWith(API.DEVICE_V2.RECEIVED_SHARES + '/')
    || url === API.DEVICE_V2.BLE_ENROLLMENT_INTENTS
    || url.startsWith(API.DEVICE_V2.BLE_ENROLLMENT_INTENTS + '/')
    || isAccessRegistrationUrl(url)
    || url === API.DEVICE_V2.EDGE_GATEWAY_ATTACHMENTS
    || url.startsWith(API.DEVICE_V2.EDGE_GATEWAY_ATTACHMENTS + '/')
    || url === API.DEVICE_V2.EDGE_GATEWAY_PERMIT_JOINS
    || url.startsWith(API.DEVICE_V2.EDGE_GATEWAY_PERMIT_JOINS + '/')
    || url === API.MESSAGE.COLLECTION
    || url.startsWith(API.MESSAGE.COLLECTION + '/')
    || url === API.MESSAGE.MARK_ALL_READ
    || url === API.NOTIFICATION_INSTALLATIONS.COLLECTION
    || url.startsWith(API.NOTIFICATION_INSTALLATIONS.COLLECTION + '/')
    || isManagedMapUrl(url)
    || isAutomationManagementUrl(url)
    || isDeviceKeyManagementUrl(url);
}

function isAccessRegistrationUrl(url: string): boolean {
  const presence = API_V2_URL + '/access-registrations/presence/';
  if (url.startsWith(presence)) return isLogicalDeviceReferenceId(url.slice(presence.length));
  const collection = API.DEVICE_V2.ACCESS_REGISTRATION_INTENTS;
  if (url === collection) return true;
  if (!url.startsWith(collection + '/')) return false;
  const rest = url.slice(collection.length + 1);
  return /^(?!A{22}(?:\/|$))[A-Za-z0-9_-]{21}[AQgw](?:\/(?:commit|cancel))?$/.test(rest);
}

function isManagedMapUrl(url: string): boolean {
  if (url === API.MAPS.CONFIG) return true;
  const prefix = API_V2_URL + '/maps/tiles/';
  if (!url.startsWith(prefix)) return false;
  const match = /^(base|annotation)\/([1-9]\d?)\/(0|[1-9]\d*)\/(0|[1-9]\d*)$/.exec(url.slice(prefix.length));
  if (!match) return false;
  const z = Number(match[2]), x = Number(match[3]), y = Number(match[4]);
  return z <= 18 && Number.isSafeInteger(x) && Number.isSafeInteger(y) && x < 2 ** z && y < 2 ** z;
}

function isAutomationManagementUrl(url: string): boolean {
  const path = url.split(/[?#]/, 1)[0];
  if (path === API.AUTOMATION.LIST) return true;
  const prefix = API.AUTOMATION.LIST + '/';
  return path.startsWith(prefix)
    && /^[A-Za-z0-9_-]{1,128}(?:\/retire)?$/.test(path.slice(prefix.length));
}

function isDeviceKeyManagementUrl(url: string): boolean {
  const originalUrl = url;
  // Range/cursor query parameters must not bypass the account Bearer chain.
  url = url.split(/[?#]/, 1)[0];
  if (url === API_V2_URL + '/devices') return true;
  if (url === API.DEVICE_V2.RESOLVE_INSTANCE) return true;
  if (url === API.DEVICE_V2.ENABLE_CLOUD) return true;

  const prefix = API_V2_URL + '/devices/';

  if (!url.startsWith(prefix)) return false;

  const parts = url.slice(prefix.length).split('/');

  if (!parts[0]) return false;
  if (parts.length === 1) return true;

  if (parts.length === 2) {
    if (parts[1] === 'registration-binding') {
      return originalUrl === url && isLogicalDeviceReferenceId(parts[0]) && registrationDirectoryEnabled();
    }
    return parts[1] === 'manifest'
      || (parts[1] === 'direct-admin:bootstrap' && originalUrl === url
        && parts[0].startsWith('device_') && isLogicalDeviceReferenceId(parts[0]))
      || (parts[1] === 'state' && originalUrl === url && /^[A-Za-z0-9_-]{1,128}$/.test(parts[0]))
      || parts[1] === 'device-key:reveal'
      || parts[1] === 'tasks:execute'
      || (parts[1] === 'tasks:snapshot' && originalUrl === url && /^[A-Za-z0-9_-]{1,128}$/.test(parts[0]))
      || parts[1] === 'tasks:admin-ble-digest'
      || parts[1] === 'tasks:admin-ble-bootstrap-status'
      || parts[1] === 'local-access'
      || parts[1] === 'device-key:rotate'
      || parts[1] === 'presence-key'
      || parts[1] === 'presence-key:allocate'
      || parts[1] === 'presence-key:rotate'
      || parts[1] === 'presence-key:sync'
      || parts[1] === 'presence-key:confirm'
      || parts[1] === 'page-layout'
      || parts[1] === 'display-metadata'
      || parts[1] === 'location'
      || parts[1] === 'activity'
      || parts[1] === 'state-history'
      || parts[1] === 'periodic-history'
      || parts[1] === 'periodic-history-policy'
      || parts[1] === 'ui-config'
      || parts[1] === 'console'
      || parts[1] === 'console-link'
      || parts[1] === 'console-public-access'
      || parts[1] === 'share-invitations'
      || parts[1] === 'shares';
  }

  return parts.length === 3
    && !!parts[2]
    && (parts[1] === 'share-invitations' || parts[1] === 'shares'
      || (parts[1] === 'location' && (parts[2] === 'latest' || parts[2] === 'lease'
        || (parts[2] === 'network' && originalUrl === url && /^[A-Za-z0-9_-]{1,128}$/.test(parts[0]))))
      || (parts[1] === 'direct-access' && parts[2] === 'admin'));
}
