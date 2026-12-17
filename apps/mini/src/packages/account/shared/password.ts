// Do not silently truncate a pasted password at the bcrypt byte boundary. Let the shopper
// correct it, and allow the whole old credential even if it predates today's creation rules.
export const PASSWORD_MIN = 6;
export const OLD_PASSWORD_MAX = 128;
export const PASSWORD_INPUT_MAX = 128;
const MAX_BYTES = 72;

/** TextEncoder is not guaranteed in the mini runtime. A lone surrogate encodes as U+FFFD. */
function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const point = value.codePointAt(i) ?? 0;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (point > 0xffff) i += 1;
  }
  return bytes;
}

export interface PasswordPair {
  password: string;
  confirm: string;
}

/** Per-field messages for a new password and its repeat; `{}` when both are fine. */
export function checkNewPassword({ password, confirm }: PasswordPair): {
  password?: string;
  confirm?: string;
} {
  if (password.length < PASSWORD_MIN) return { password: '密码至少 6 位' };
  if (utf8Bytes(password) > MAX_BYTES)
    return { password: '密码过长（最多 72 字节，约 24 个汉字）' };
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z0-9]/].filter((re) => re.test(password));
  if (classes.length < 2) return { password: '密码需包含字母、数字或符号中的至少两类' };
  if (confirm !== password) return { confirm: '两次输入的密码不一致' };
  return {};
}
