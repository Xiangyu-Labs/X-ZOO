'use client';
import { useState } from 'react';
import { Alert, Button, Card, Flex, InputNumber, Select, Tag } from 'antd';
import { couponAdminList } from '@shop/contracts/coupon/coupon.admin.contract';
import { pointOffers, pointSetOffer } from '@shop/contracts/coupon/coupon.points.contract';
import { useRouteQuery } from '@/admin/api/hooks';
import { ConfirmButton } from '@/admin/kit/confirm-button';
import { PageContainer } from '@/admin/kit/page-container';
import { useCan } from '@/admin/session/session-provider';

export default function Points() {
  const can = useCan();
  const [keyword, setKeyword] = useState('');
  const [template, setTemplate] = useState<string>();
  const [cost, setCost] = useState<number | null>(10);
  const write = can('coupon:grant:write');
  const read = can('coupon:template:read');
  const list = useRouteQuery(pointOffers, {}, { enabled: write });
  const coupons = useRouteQuery(
    couponAdminList,
    { query: { keyword, claimMode: 'admin_grant', status: 'active', page: 1, pageSize: 100 } },
    { enabled: write && read },
  );
  if (!write) return null;
  return (
    <PageContainer subTitle="每日签到 5 分。订单完成后每满 1 元得 1 分，退款扣回相应积分。">
      <Flex vertical gap={16}>
        <Card title="设置兑换商品">
          {read ? (
            <Flex gap={12} align="center" wrap>
              <Select
                aria-label="优惠券"
                placeholder="搜索已启用的后台发放券"
                style={{ width: 300 }}
                showSearch={{ filterOption: false, onSearch: setKeyword }}
                value={template}
                onChange={setTemplate}
                options={
                  coupons.data?.items.map((t) => ({
                    label: t.name + ' · ID ' + t.id,
                    value: t.id,
                  })) ?? []
                }
              />
              <InputNumber
                aria-label="所需积分"
                precision={0}
                min={1}
                max={1000000}
                value={cost}
                onChange={setCost}
              />
              积分
              {template && cost ? (
                <ConfirmButton
                  route={pointSetOffer}
                  permission="coupon:grant:write"
                  input={{ body: { templateId: template, cost } }}
                  invalidate={[pointOffers]}
                  title="确认上架或更新该券的兑换积分？"
                  successMessage="兑换设置已保存"
                >
                  保存并上架
                </ConfirmButton>
              ) : (
                <Button disabled>保存并上架</Button>
              )}
            </Flex>
          ) : (
            <Alert title="需要查看优惠券权限才能选择兑换商品" />
          )}
        </Card>
        <Card title="积分商城">
          {list.data?.items.length === 0 ? '尚未设置兑换商品' : null}
          {list.data?.items.map((t) => (
            <Flex
              key={t.templateId}
              align="center"
              justify="space-between"
              style={{ paddingBlock: 10 }}
            >
              <div>
                {t.name} <Tag>{t.cost} 积分</Tag>
                {t.available ? '可兑换' : '暂不可兑换'}
              </div>
              <ConfirmButton
                route={pointSetOffer}
                input={{ body: { templateId: t.templateId, cost: null } }}
                permission="coupon:grant:write"
                invalidate={[pointOffers]}
                title="确认下架？已兑换的优惠券不受影响。"
                successMessage="兑换商品已下架"
              >
                下架
              </ConfirmButton>
            </Flex>
          ))}
        </Card>
      </Flex>
    </PageContainer>
  );
}
