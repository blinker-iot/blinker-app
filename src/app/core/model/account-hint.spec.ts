import type { UserData } from './data.model';
import { accountHint } from './account-hint';

describe('account hints shared by import, profile and AI', () => {
  const user = { id: 'self', nickname: 'aily-demo5678', email: 'dev@example.test',
    phone: '+86 138 0000 0011', subscriptionPlan: { name: 'pro', status: 'active' } } as UserData;

  it('omits prior identities and never uses the login identifier as a display name', () => {
    expect(accountHint(user, 'different')).toBeUndefined();
    expect(accountHint(user, undefined)).toBeUndefined();
    expect(accountHint(undefined, 'self')).toBeUndefined();
    expect(accountHint({ ...user, phone: '', email: '', nickname: 'self' }, 'self')?.contact).toBe('');
  });

  it('distinguishes plans and shows only masked contact details, never virtual email', () => {
    expect(accountHint(user, 'self')).toEqual({ tier: 'Pro', contact: '•••• 0011' });
    expect(accountHint({ ...user, phone: '138****0011' }, 'self')?.contact).toBe('•••• 0011');
    expect(accountHint({ ...user, phone: '' }, 'self')?.contact).toBe('d…@e…');
    expect(accountHint({ ...user, phone: '', emailIsVirtual: true }, 'self')?.contact).toBe('aily-…5678');
    expect(accountHint({ ...user, subscriptionPlan: { ...user.subscriptionPlan!, status: 'expired' } },
      'self')?.tier).toBe('');
  });
});
