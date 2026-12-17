import { describe, expect, it } from 'vitest';
import { checkNewPassword } from './password';

describe('checkNewPassword', () => {
  it.each(['a'.repeat(71) + '1', '密'.repeat(23) + 'abc', '🙂'.repeat(17) + 'ab12'])(
    'respects the 72-byte limit: %s',
    (password) => {
      expect(checkNewPassword({ password, confirm: password })).toEqual({});
      expect(
        checkNewPassword({ password: password + 'a', confirm: password + 'a' }).password,
      ).toContain('72 字节');
    },
  );
  it('wants at least 6 characters of two kinds, then the same twice', () => {
    expect(checkNewPassword({ password: 'ab123', confirm: 'ab123' })).toEqual({
      password: '密码至少 6 位',
    });
    expect(checkNewPassword({ password: '123456', confirm: '123456' })).toEqual({
      password: '密码需包含字母、数字或符号中的至少两类',
    });
    expect(checkNewPassword({ password: 'abc123', confirm: 'abc124' })).toEqual({
      confirm: '两次输入的密码不一致',
    });
    expect(checkNewPassword({ password: 'abc123', confirm: 'abc123' })).toEqual({});
  });
});
