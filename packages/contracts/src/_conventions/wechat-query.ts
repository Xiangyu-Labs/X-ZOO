import { z } from 'zod';

const token = z.string().min(1);
const base = z.object({ timestamp: token, nonce: token });
export const wechatVerifyQuery = base.extend({ signature: token, echostr: token });
export const wechatEventQuery = base
  .extend({
    signature: token.optional(),
    msg_signature: token.optional(),
    encrypt_type: z.string().optional(),
    openid: z.string().optional(),
  })
  .refine(
    (q) => (q.encrypt_type === 'aes' ? !!q.msg_signature : !!(q.signature || q.msg_signature)),
    '缺少回调签名',
  );
