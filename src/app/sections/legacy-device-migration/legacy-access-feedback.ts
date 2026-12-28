import { GatewayHttpError } from '../../core/model/response.model';

export const inactiveOwnerHint = '当前新版账号暂时无法接收设备资料。请到「我的」核对新版账号，重新登录同一账号后再同步。';

/** Only a confirmed migration rejection should stop the current guide.
 * Network failures and interrupted BLE registrations keep their recovery flow. */
export function legacyAccessRejection(error: unknown): string | undefined {
  if (!(error instanceof GatewayHttpError)) return;
  if (error.httpStatus === 403 && error.code === 'LEGACY_DEVICE_OWNER_INACTIVE') return inactiveOwnerHint;
  if (error.httpStatus !== 409) return;
  switch (error.code) {
    case 'LEGACY_DEVICE_OWNERSHIP_CONFLICT':
      return '请核对首次迁入时使用的新版账号和点灯 2.0 账号。登录当时的新版账号后，可在首页查看已迁入的设备。';
    case 'LEGACY_DEVICE_TARGET_UNAVAILABLE':
      return '已关联的设备当前不可用。请返回首页核对设备状态，仍有问题请联系支持人员。';
    case 'LEGACY_DEVICE_TARGET_CONFLICT':
      return '这台旧设备已有其他接入记录。请返回迁入页面核对已接入的设备。';
  }
}
