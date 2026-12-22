import type { UserData } from './data.model';
import { accountHint, accountLabel } from './account-hint';

describe('account hints shared by import, profile and AI', () => {
  const user = { id: 'self', nickname: 'aily-demo5678', email: 'dev@example.test',
    phone: '+86 138 0000 0011', subscriptionPlan: { name: 'pro', status: 'active' } } as UserData;

  it('omits prior identities and never uses the login identifier as a display name', () => {
    expect(accountHint(user, 'different')).toBeUndefined();
    expect(accountHint(user, undefined)).toBeUndefined();
    expect(accountHint(undefined, 'self')).toBeUndefined();
    expect(accountHint({ ...user, phone: '', email: '', nickname: 'self' }, 'self')?.contact).toBe('');
  });

  it('distinguishes matching contacts by masked nickname without revealing a sign-in ID or virtual alias', () => {
    expect(accountLabel(user, 'self')).toBe('Pro · •••• 0011 · aily-…5678');
    expect(accountLabel({ ...user, id: 'other', nickname: 'aily_demo4321' }, 'other')).toBe('Pro · •••• 0011 · aily-…4321');
    expect(accountLabel({ ...user, phone: '', email: '' }, 'self')).toBe('Pro · aily-…5678');
    expect(accountLabel({ ...user, nickname: 'Name 12345' }, 'self')).toBe('Pro · •••• 0011');
    expect(accountLabel({ ...user, id: 'aily-Demo5678' }, 'aily-Demo5678')).toBe('Pro · •••• 0011');
    expect(accountLabel({ ...user, email: 'aily-Demo5678@example.test', emailIsVirtual: true }, 'self'))
      .toBe('Pro · •••• 0011');
    expect(accountLabel(user, 'other')).toBe('');
  });

  it('distinguishes plans and shows only masked contact details, never virtual email', () => {
    expect(accountHint(user, 'self')).toEqual({ tier: 'Pro', contact: '•••• 0011', nicknameHint: 'aily-…5678' });
    expect(accountHint({ ...user, phone: '138****0011' }, 'self')?.contact).toBe('•••• 0011');
    expect(accountHint({ ...user, phone: '' }, 'self')?.contact).toBe('d…@e…');
    expect(accountHint({ ...user, phone: '', emailIsVirtual: true }, 'self')?.contact).toBe('aily-…5678');
    expect(accountHint({ ...user, subscriptionPlan: { ...user.subscriptionPlan!, status: 'expired' } },
      'self')?.tier).toBe('');
  });
});
