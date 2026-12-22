import type { UserData } from './data.model';

/** Use only the current profile. A nickname, a plan or a contact is not proof of ownership. */
export function accountHint(user: UserData | undefined, accountId: string | undefined) {
  if (!accountId || !user || user.id !== accountId) return;
  const plan = user.subscriptionPlan;
  const tier = plan?.status !== 'active' ? '' : plan.name === 'pro_plus' ? 'Pro Plus'
    : plan.name === 'pro' ? 'Pro' : plan.name === 'free' ? 'Free' : '';
  const phone = typeof user.phone === 'string' ? user.phone.replace(/[\s()-]/g, '') : '';
  const email = !user.emailIsVirtual && typeof user.email === 'string'
    ? /^([a-z0-9])[^@\s]*@([a-z0-9])[^@\s]*\.[a-z]+$/i.exec(user.email.trim()) : null;
  const handle = typeof user.nickname === 'string' && /^aily[-_][a-z0-9]{5,}$/i.test(user.nickname)
    ? 'aily-…' + user.nickname.slice(-4) : '';
  const contact = /^\+?\d{7,15}$/.test(phone) || /^\+?\d{1,4}\*{3,}\d{4}$/.test(phone)
    ? '•••• ' + phone.slice(-4) : email ? email[1] + '…@' + email[2] + '…' : handle;
  return { contact, tier };
}
