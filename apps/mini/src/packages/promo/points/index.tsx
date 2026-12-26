import { useRef } from 'react';
import { Text, View } from '@tarojs/components';
import { routeKey, useRouteMutation, useRouteQuery } from '@shop/api-client/react';
import { COUPON_READS, DECOR_PAGE_READS } from '@/data/stale-reads';
import { useRefetchOnShow } from '@/data/use-refetch-on-show';
import { newIdempotencyKey } from '@/features/checkout/draft';
import { errorMessage } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';
import { navigate } from '@/platform';
import { LoginCard } from '@/session/login-card';
import { Button } from '@/ui/button';
import { ErrorBlock } from '@/ui/error-block';
import { confirm, toast } from '@/ui/feedback';
import { PageShell } from '@/ui/page-shell';
import './index.scss';

export default function PointsPage() {
  return (
    <PageShell title="积分商城">
      <LoginCard reason="登录后签到、兑换积分" redirect={{ route: 'points', params: {} }}>
        <Wallet />
      </LoginCard>
    </PageShell>
  );
}
const invalidate = [...COUPON_READS, ...DECOR_PAGE_READS];
function Wallet() {
  const wallet = useRouteQuery('coupon.pointSummary', {});
  useRefetchOnShow(routeKey('coupon.pointSummary'), { when: 'always' });
  const sign = useRouteMutation('coupon.pointSign', { invalidate: ['coupon.pointSummary'] });
  const exchange = useRouteMutation('coupon.pointRedeem', { invalidate });
  const undo = useRouteMutation('coupon.pointReturn', { invalidate });
  const keys = useRef(new Map<string, string>());
  const data = wallet.data;
  if (wallet.isError) return <ErrorBlock error={wallet.error} onRetry={() => wallet.refetch()} />;
  if (!data) return <View className="points">正在加载积分…</View>;
  async function act(fn: () => Promise<string>) {
    try {
      toast.text(await fn());
    } catch (error) {
      toast.text(errorMessage(error));
      await wallet.refetch();
    }
  }
  return (
    <View className="points">
      <View className="points__hero">
        <View className="points__row">
          <View>
            <Text>我的积分</Text>
            <View className="points__balance">{data.balance}</View>
          </View>
          <Button
            variant="secondary"
            disabled={data.signed}
            onClick={() =>
              act(async () =>
                (await sign.mutateAsync({})).added ? '签到成功，获得 5 积分' : '今天已签到',
              )
            }
          >
            {data.signed ? '今日已签到' : '签到 +5'}
          </Button>
        </View>
        <Text>每天签到得 5 积分，订单完成后实付每满 1 元得 1 积分，退款扣回相应积分。</Text>
      </View>
      <View className="points__row">
        <Text className="points__title">兑换好券</Text>
        <Button
          size="sm"
          variant="text"
          onClick={() => navigate({ route: 'myCoupons', params: {} })}
        >
          我的优惠券
        </Button>
      </View>
      {!data.offers.length ? <View className="points__card">暂无可兑换的优惠券</View> : null}
      {data.offers.map((o) => (
        <View key={o.templateId} className="points__card points__row">
          <View>
            <View className="points__value">
              ¥{o.discountAmount}
              <Text className="points__note">
                {o.minSpend === '0.00' ? '无门槛' : '满 ' + o.minSpend + ' 元可用'}
              </Text>
            </View>
            <Text>{o.name}</Text>
          </View>
          <Button
            size="sm"
            disabled={data.balance < o.cost || exchange.isPending}
            onClick={async () => {
              if (
                !(await confirm({
                  content: '使用 ' + o.cost + ' 积分兑换「' + o.name + '」？',
                  confirmText: '确认兑换',
                }))
              )
                return;
              return act(async () => {
                const id = o.templateId + '-' + o.cost;
                const key = keys.current.get(id) ?? newIdempotencyKey();
                keys.current.set(id, key);
                await exchange.mutateAsync({
                  body: { key, templateId: o.templateId, cost: o.cost },
                });
                keys.current.delete(id);
                return '已放入我的优惠券';
              });
            }}
          >
            {o.cost} 积分兑换
          </Button>
        </View>
      ))}
      <View className="points__title">积分明细</View>
      <View className="points__card">
        {!data.entries.length ? '暂无记录' : null}
        {data.entries.map((e) => (
          <View className="points__row" key={e.id}>
            <View>
              <View>{e.label}</View>
              <Text className="points__note">{formatDateTime(e.createdAt)}</Text>
            </View>
            {e.returnable ? (
              <Button
                variant="text"
                size="sm"
                onClick={async () => {
                  if (
                    await confirm({
                      content: '退回这张优惠券并返还 ' + -e.delta + ' 积分？',
                      confirmText: '退回',
                    })
                  )
                    return act(async () => {
                      await undo.mutateAsync({ params: { id: e.id } });
                      return '积分已返还';
                    });
                }}
              >
                退回
              </Button>
            ) : null}
            <Text>
              {e.delta > 0 ? '+' : ''}
              {e.delta}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
