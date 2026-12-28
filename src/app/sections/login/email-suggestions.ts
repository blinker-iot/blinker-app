const EMAIL_DOMAINS = [
  'qq.com', '163.com', 'sina.com', 'hotmail.com', 'gmail.com', 'sohu.com', '139.com',
  'yeah.net', 'sina.cn', '126.com', 'outlook.com', 'icloud.com', 'foxmail.com', 'aily.pro',
] as const;

export function emailSuggestions(value: string): string[] {
  if (!value || /\s/.test(value)) return [];

  const [username, domain = '', extra] = value.split('@');
  if (!username || extra !== undefined) return [];

  const prefix = domain.toLowerCase();
  return EMAIL_DOMAINS
    .filter(candidate => candidate !== prefix && candidate.startsWith(prefix))
    .map(candidate => username + '@' + candidate);
}
