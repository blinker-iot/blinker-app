import type { UserData } from './data.model';

/** Use only the current profile. A nickname, a plan or a contact is not proof of ownership. */
export function accountHint(user: UserData | undefined, accountId: string | undefined) {
  if (typeof accountId !== 'string' || !accountId || !user || user.id !== accountId) return;
  const plan = user.subscriptionPlan;
  const tier = plan?.status !== 'active' ? '' : plan.name === 'pro_plus' ? 'Pro Plus'
    : plan.name === 'pro' ? 'Pro' : plan.name === 'free' ? 'Free' : '';
  const phone = typeof user.phone === 'string' ? user.phone.replace(/[\s()-]/g, '') : '';
  const email = !user.emailIsVirtual && typeof user.email === 'string'
    ? /^([a-z0-9])[^@\s]*@([a-z0-9])[^@\s]*\.[a-z]+$/i.exec(user.email.trim()) : null;
  // Some accounts have the same masked contact. The nickname is a visual
  // hint only. Never derive a label from the login ID or the virtual email.
  const nickname = typeof user.nickname === 'string' ? user.nickname.trim() : '';
  const virtual = user.emailIsVirtual && typeof user.email === 'string'
    ? user.email.trim().split('@')[0].toLowerCase() : '';
  const handle = /^aily[-_][a-z0-9]{5,}$/i.test(nickname)
    && nickname.toLowerCase() !== accountId.toLowerCase() && nickname.toLowerCase() !== virtual
    ? 'aily-…' + nickname.slice(-4) : '';
  const contact = /^\+?\d{7,15}$/.test(phone) || /^\+?\d{1,4}\*{3,}\d{4}$/.test(phone)
    ? '•••• ' + phone.slice(-4) : email ? email[1] + '…@' + email[2] + '…' : handle;
  return { contact, tier, ...(handle && contact !== handle ? { nicknameHint: handle } : {}) };
}

export function accountLabel(user: UserData | undefined, accountId: string | undefined) {
  const hint = accountHint(user, accountId);
  return [hint?.tier, hint?.contact, hint?.nicknameHint].filter(Boolean).join(' · ');
}
