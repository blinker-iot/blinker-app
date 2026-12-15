// Read-only native capability check; this never authorizes or stores a session.
export async function wechatAvailability(input: {
  native: boolean;
  platform: string;
  pluginAvailable: boolean;
  installed: () => Promise<{ value: boolean }>;
}): Promise<string | null> {
  if (!input.native || !['android', 'ios'].includes(input.platform)) {
    return '请在手机App中使用微信登录；当前可使用邮箱验证码登录。';
  }
  if (!input.pluginAvailable) return '当前App未提供微信登录组件，请使用邮箱验证码登录。';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      input.installed(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000); }),
    ]);
    if (result === null) return '微信可用性检查超时，请重试或使用邮箱验证码登录。';
    return result.value === true ? null : '未检测到微信，请安装微信或使用邮箱验证码登录。';
  } catch {
    return '微信登录组件暂不可用，请使用邮箱验证码登录。';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
