import { describe, it, expect, vi } from 'vitest';
import { signIn, signOut } from '@/test/account-fixture';
import {
  beginAddressFlow,
  takeImportedAddress,
  takeNewAddress,
  cancelAddressFlow,
  handBackNewAddress,
} from './address-bridge';

const draft = {
  receiverName: '收件人',
  receiverPhone: '',
  detail: '待核对',
  region: null,
  postCode: null,
  isDefault: false,
};
describe('address handoff', () => {
  it('accepts only the initiating page and session, once', () => {
    signIn();
    const key = beginAddressFlow(draft, true);
    expect(takeImportedAddress(undefined)).toBeNull();
    expect(takeImportedAddress(key)).toEqual(draft);
    expect(takeImportedAddress(key)).toBeNull();
    handBackNewAddress(key, '5');
    expect(takeNewAddress('different')).toBeNull();
    expect(takeNewAddress(key)).toBe('5');
    expect(takeNewAddress(key)).toBeNull();
  });
  it('clears cancelled, expired and unowned drafts', () => {
    signIn();
    const first = beginAddressFlow(draft, true);
    cancelAddressFlow(first);
    expect(takeImportedAddress(first)).toBeNull();
    const second = beginAddressFlow(draft, false);
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000);
    try {
      expect(takeImportedAddress(second)).toBeNull();
    } finally {
      time.mockRestore();
    }
    const third = beginAddressFlow(draft, false);
    signOut();
    expect(takeImportedAddress(third)).toBeNull();
  });
});
