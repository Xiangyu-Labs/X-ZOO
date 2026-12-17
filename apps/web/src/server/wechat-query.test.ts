import { describe, it, expect } from 'vitest';
import { wechatQuery } from './wechat-query';

describe('callback wire query', () => {
  const build = (method: string, query: string) =>
    new Request('https://shop.test/?timestamp=1&nonce=n&' + query, { method });
  it('requires exactly one scalar per field and the right signature family', () => {
    expect(wechatQuery(build('GET', 'signature=s&echostr=e'))).toMatchObject({ echostr: 'e' });
    expect(wechatQuery(build('GET', 'signature=s'))).toBeNull();
    expect(wechatQuery(build('POST', 'signature=s&nonce=n'))).toBeNull();
    expect(wechatQuery(build('POST', 'encrypt_type=aes'))).toBeNull();
    expect(wechatQuery(build('POST', 'encrypt_type=aes&msg_signature=m'))).toMatchObject({
      msg_signature: 'm',
    });
    expect(wechatQuery(build('POST', 'signature=s'))).toMatchObject({ signature: 's' });
  });
});
