import { Fragment, type ReactNode } from 'react';
import { Text, View } from '@tarojs/components';
import type { StorefrontRoute } from '@shop/api-client/routes';
import { navigate } from '@/platform';
import { useAppConfig } from '@/app-config';
import { Button } from '@/ui/button';
import { Empty } from '@/ui/empty';
import { useSession, sessionScope } from './session';
import './login-card.scss';
export interface LoginCardProps {
  children: ReactNode;
  /** Why signing in helps here: 「登录后即可购买」. */
  reason: string;
  /** Where the SMS login comes back to; the current page, usually. */
  redirect?: StorefrontRoute | undefined;
}

/**
 * Renders `children` for a signed-in shopper, and what it takes to get there otherwise: a line
 * while the silent sign-in runs and links to the same login page for
 * every sign-in method. That page checks agreement before requesting a phone number.
 * Never navigates away by itself (C05): browsing never needs a session.
 */
export function LoginCard({ children, reason, redirect }: LoginCardProps) {
  const config = useAppConfig();
  const session = useSession((state) => state.session);
  if (session.status === 'signed-in' || (session.status === 'signing-in' && session.renewingFor))
    return <Fragment key={sessionScope(session)}>{children}</Fragment>;

  const toLoginPage = (mode?: 'sms') =>
    navigate({
      route: 'login',
      params: {
        ...(redirect ? { redirect: JSON.stringify(redirect) } : {}),
        ...(mode ? { mode } : {}),
      },
    }).catch(() => undefined);

  return (
    <View className="shop-login-card" id="login-card">
      {session.status === 'phone-required' ? (
        <>
          <Text className="shop-login-card__reason">{reason}</Text>
          <Button variant="primary" size="lg" block onClick={() => toLoginPage()}>
            前往登录
          </Button>
          {config?.auth.phone !== false ? (
            <Button variant="text" size="sm" onClick={() => toLoginPage('sms')}>
              短信验证码登录
            </Button>
          ) : null}
        </>
      ) : session.status === 'failed' ? (
        <>
          <Text className="shop-login-card__reason">{session.message}</Text>
          <Button variant="primary" size="lg" block onClick={() => toLoginPage()}>
            重新登录
          </Button>
          <Button variant="text" size="sm" onClick={() => toLoginPage()}>
            其他方式登录
          </Button>
        </>
      ) : session.status === 'signed-out' ? (
        <>
          <Text className="shop-login-card__reason">{reason}</Text>
          <Button variant="primary" size="lg" block onClick={() => toLoginPage()}>
            登录
          </Button>
          <Button variant="text" size="sm" onClick={() => toLoginPage()}>
            其他方式登录
          </Button>
        </>
      ) : (
        <Text className="shop-login-card__reason">登录中…</Text>
      )}
    </View>
  );
}

/**
 * A whole page's worth of LoginCard (design.md §4.5 `LoginGate`): 我的订单, 我的优惠券… for a
 * shopper who is not signed in; the page itself stays reachable (C05).
 */
export function LoginGate({ children, reason, redirect }: LoginCardProps) {
  const session = useSession((state) => state.session);
  if (session.status === 'signed-in' || (session.status === 'signing-in' && session.renewingFor))
    return <Fragment key={sessionScope(session)}>{children}</Fragment>;
  return (
    <View className="shop-login-gate">
      <Empty image="general" title="还没有登录" description={reason} />
      <LoginCard reason={reason} redirect={redirect}>
        {null}
      </LoginCard>
    </View>
  );
}
