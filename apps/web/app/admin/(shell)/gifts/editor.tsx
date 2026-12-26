'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Alert,
  Button,
  Card,
  Flex,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Typography,
  message,
} from 'antd';
import { giftCreate, giftList } from '@shop/contracts/catalog/catalog.gifts.contract';
import { giftForm, type GiftForm } from '@shop/contracts/catalog/gifts';
import { useRouteMutation } from '@/admin/api/hooks';
import { DateField } from '@/admin/kit/form/date-fields';
import { MoneyInput } from '@/admin/kit/form/money-input';
import { moneyToFen } from '@/admin/kit/money';
import { PageContainer } from '@/admin/kit/page-container';
import { useCan } from '@/admin/session/session-provider';
import {
  GiftLines,
  Picker,
  SkuDialog,
  type Assignments,
  type Gift,
  type Product,
} from './selection';

type Tier = { count: number; amount?: string | undefined; gifts: Gift[] };
function plain(gifts: Gift[]) {
  return gifts.map(({ skuId, quantity }) => ({ skuId, quantity }));
}
export function GiftEditor({ threshold }: { threshold: boolean }) {
  const can = useCan();
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [startsAt, setStart] = useState<string | null>(null);
  const [endsAt, setEnd] = useState<string | null>(null);
  const [mode, setMode] = useState<GiftForm['mode']>(threshold ? 'count' : 'product');
  const [products, setProducts] = useState<Product[]>([]);
  const [byProduct, setByProduct] = useState<Assignments>({});
  const [bySku, setBySku] = useState<Record<string, Assignments>>({});
  const [tiers, setTiers] = useState<Tier[]>([{ count: 1, gifts: [] }]);
  const [picking, pick] = useState(false);
  const [editing, edit] = useState<Product>();
  const create = useRouteMutation(giftCreate, {
    invalidate: [giftList],
    successMessage: '赠品活动已发布',
  });
  if (!can('catalog:gift:write') || !can('catalog:product:read'))
    return <Alert type="warning" title="需要赠品管理及商品查看权限" />;
  function update(i: number, patch: Partial<Tier>) {
    setTiers(tiers.map((t, j) => (i === j ? { ...t, ...patch } : t)));
  }
  async function publish() {
    if (!title.trim()) return message.warning('请填写活动标题');
    if (!startsAt || !endsAt) return message.warning('请填写活动时间');
    if (!products.length) return message.warning('请选择活动商品');
    const rules = threshold
      ? tiers.map((t) => ({
          threshold: mode === 'amount' ? Number(moneyToFen(t.amount ?? '0')) : t.count,
          gifts: plain(t.gifts),
        }))
      : products.flatMap(({ id }): GiftForm['rules'] =>
          mode === 'product'
            ? [{ productId: id, gifts: plain(byProduct[id] ?? []) }]
            : Object.entries(bySku[id] ?? {}).flatMap(([skuId, gifts]) =>
                gifts.length ? [{ productId: id, skuId, gifts: plain(gifts) }] : [],
              ),
        );
    if (rules.some((r) => !r.gifts.length || r.gifts.some((g) => !g.quantity)))
      return message.warning('请添加赠品并填写赠品件数');
    const result = giftForm.safeParse({
      title,
      startsAt,
      endsAt,
      mode,
      productIds: products.map((p) => p.id),
      rules,
    });
    if (!result.success) {
      const text = result.error.issues[0]?.message;
      return message.warning(
        text && /^[\u4e00-\u9fff]/.test(text) ? text : '请检查赠品数量和优惠门槛',
      );
    }
    await create.mutateAsync({ body: result.data });
    router.push(
      can('catalog:gift:read')
        ? '/admin/gifts/activities?group=' + (threshold ? 'threshold' : 'buy')
        : '/admin',
    );
  }
  return (
    <PageContainer
      title={threshold ? '新建店铺满赠' : '新建商品买赠'}
      footer={
        <Flex justify="center" gap={12}>
          <Button onClick={() => router.back()}>取消</Button>
          <Popconfirm title="确认发布赠品活动？到达开始时间后自动生效。" onConfirm={publish}>
            <Button type="primary" loading={create.isPending}>
              发布活动
            </Button>
          </Popconfirm>
        </Flex>
      }
    >
      <Flex vertical gap={16}>
        <Card title="活动信息">
          <Flex vertical gap={16}>
            <Flex gap={16} align="center">
              <label htmlFor="title">活动标题</label>
              <Input
                id="title"
                value={title}
                placeholder="请填写活动标题"
                maxLength={80}
                showCount
                style={{ maxWidth: 520 }}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Flex>
            <Flex gap={16} align="center">
              <span>活动时间</span>
              <DateField
                showTime
                value={startsAt}
                placeholder="开始时间"
                onChange={setStart}
                style={{ maxWidth: 245 }}
              />{' '}
              至{' '}
              <DateField
                showTime
                endOfDay
                value={endsAt}
                placeholder="结束时间"
                onChange={setEnd}
                style={{ maxWidth: 245 }}
              />
            </Flex>
            <Flex gap={16} align="center">
              <span>{threshold ? '优惠方式' : '活动级别'}</span>
              <Radio.Group
                value={mode}
                optionType="button"
                buttonStyle="solid"
                onChange={(e) => setMode(e.target.value)}
                options={
                  threshold
                    ? [
                        { label: '满件赠', value: 'count' },
                        { label: '满元赠', value: 'amount' },
                      ]
                    : [
                        { label: '商品级', value: 'product' },
                        { label: 'SKU级', value: 'sku' },
                      ]
                }
              />
            </Flex>
            <Typography.Text type="secondary">
              {threshold
                ? '仅统计所选商品，按优惠券抵扣前的商品金额或件数计算，只赠送达到的最高档。'
                : '每买一件按设置赠送一份，多买多赠。商品级适用于全部规格。'}{' '}
              赠品库存不足时不赠送。
            </Typography.Text>
          </Flex>
        </Card>
        {threshold ? (
          <Card title="设置优惠">
            <Flex vertical gap={16}>
              {tiers.map((tier, i) => (
                <Card
                  key={i}
                  size="small"
                  title={'层级 ' + (i + 1)}
                  extra={
                    tiers.length > 1 ? (
                      <Button
                        type="link"
                        danger
                        onClick={() => setTiers(tiers.filter((t) => t !== tier))}
                      >
                        移除本级
                      </Button>
                    ) : null
                  }
                >
                  <Flex vertical gap={12}>
                    <Flex gap={8} align="center">
                      满{' '}
                      {mode === 'amount' ? (
                        <MoneyInput
                          aria-label="满赠金额"
                          style={{ width: 150 }}
                          value={tier.amount}
                          onChange={(amount) => update(i, { amount })}
                        />
                      ) : (
                        <InputNumber
                          aria-label="满赠件数"
                          precision={0}
                          min={1}
                          value={tier.count || null}
                          onChange={(count) => update(i, { count: count ?? 0 })}
                        />
                      )}{' '}
                      {mode === 'amount' ? '元' : '件'}，送{' '}
                      {tier.gifts.reduce((n, g) => n + g.quantity, 0)} 件
                    </Flex>
                    <GiftLines value={tier.gifts} onChange={(gifts) => update(i, { gifts })} />
                  </Flex>
                </Card>
              ))}
              <Button
                type="dashed"
                disabled={tiers.length >= 5}
                onClick={() =>
                  setTiers([...tiers, { count: tiers[tiers.length - 1]!.count + 1, gifts: [] }])
                }
              >
                ＋ 增加一级优惠（{tiers.length}/5）
              </Button>
            </Flex>
          </Card>
        ) : null}
        <Card
          title="选择商品"
          extra={<Button onClick={() => pick(true)}>选择活动商品（{products.length}/100）</Button>}
        >
          <Flex vertical gap={12}>
            {!products.length ? (
              <Typography.Text type="secondary">按商品标题或 ID 搜索，可跨页勾选。</Typography.Text>
            ) : null}
            {products.map((p) => (
              <Card
                key={p.id}
                size="small"
                title={p.name + ' · ID ' + p.id}
                extra={
                  <Button
                    type="link"
                    danger
                    onClick={() => setProducts(products.filter((v) => p.id !== v.id))}
                  >
                    移除
                  </Button>
                }
              >
                {mode === 'product' ? (
                  <GiftLines
                    value={byProduct[p.id] ?? []}
                    onChange={(g) => setByProduct({ ...byProduct, [p.id]: g })}
                  />
                ) : mode === 'sku' ? (
                  <Button onClick={() => edit(p)}>
                    设置SKU赠品（已设{' '}
                    {Object.values(bySku[p.id] ?? {}).filter((g) => g.length).length} 个规格）
                  </Button>
                ) : (
                  <Typography.Text type="secondary">计入满赠门槛</Typography.Text>
                )}
              </Card>
            ))}
          </Flex>
        </Card>
      </Flex>
      {picking ? (
        <Picker
          initial={products}
          save={(items) => {
            setProducts(items);
            pick(false);
          }}
          cancel={() => pick(false)}
        />
      ) : null}
      {editing ? (
        <SkuDialog
          product={editing}
          value={bySku[editing.id] ?? {}}
          cancel={() => edit(undefined)}
          save={(value) => {
            setBySku({ ...bySku, [editing.id]: value });
            edit(undefined);
          }}
        />
      ) : null}
    </PageContainer>
  );
}
