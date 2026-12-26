'use client';
import { useState } from 'react';
import {
  Button,
  Checkbox,
  Flex,
  Input,
  InputNumber,
  Modal,
  Pagination,
  Select,
  Spin,
  Typography,
} from 'antd';
import {
  catalogAdminProductList,
  catalogAdminProductDetail,
} from '@shop/contracts/catalog/catalog.product.admin.contract';
import type { AdminProductListItem, ProductSku } from '@shop/contracts/catalog/schemas';
import { useRouteQuery } from '@/admin/api/hooks';
import { formatMoney } from '@/admin/kit/money';

export type Product = Pick<AdminProductListItem, 'id' | 'name'>;
export type Gift = { skuId: string; name: string; quantity: number };

export function Picker({
  initial,
  save,
  cancel,
  single = false,
}: {
  initial: Product[];
  save: (items: Product[]) => void;
  cancel: () => void;
  single?: boolean;
}) {
  const [picked, setPicked] = useState(initial);
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState('');
  const list = useRouteQuery(catalogAdminProductList, {
    query: { keyword, page, pageSize: 8, kind: 'physical', tab: single ? 'on_shelf' : 'all' },
  });
  return (
    <Modal
      open
      title={single ? '选择赠品' : '选择活动商品'}
      okText="确认选择"
      onCancel={cancel}
      onOk={() => save(picked)}
      okButtonProps={{ disabled: !picked.length }}
    >
      <Input.Search
        placeholder="商品标题或ID"
        allowClear
        onSearch={(v) => {
          setPage(1);
          setKeyword(v.trim());
        }}
      />
      <Spin spinning={list.isFetching}>
        <Flex vertical gap={14} style={{ padding: '20px 0' }}>
          {list.data?.items.map((p) => {
            const checked = picked.some((v) => v.id === p.id);
            return (
              <Checkbox
                key={p.id}
                checked={checked}
                disabled={!single && !checked && picked.length >= 100}
                onChange={() =>
                  setPicked(
                    checked ? picked.filter((v) => v.id !== p.id) : single ? [p] : [...picked, p],
                  )
                }
              >
                {p.name} {formatMoney(p.price)}
                <Typography.Text type="secondary">
                  ID {p.id} · 库存 {p.stock}
                </Typography.Text>
              </Checkbox>
            );
          })}
          {list.data?.total === 0 ? '未找到商品' : null}
        </Flex>
      </Spin>
      <Flex justify="space-between">
        <Typography.Text>
          已选 {picked.length} / {single ? 1 : 100}
        </Typography.Text>
        <Pagination
          size="small"
          current={page}
          pageSize={8}
          showSizeChanger={false}
          total={list.data?.total ?? 0}
          onChange={setPage}
        />
      </Flex>
    </Modal>
  );
}
export function GiftLines({ value, onChange }: { value: Gift[]; onChange: (v: Gift[]) => void }) {
  const [picking, pick] = useState(false);
  const [product, setProduct] = useState<Product>();
  return (
    <Flex vertical gap={8}>
      {value.map((g) => (
        <Flex key={g.skuId} align="center" gap={8} wrap>
          <Typography.Text>{g.name}</Typography.Text> ×
          <InputNumber
            aria-label="赠品件数"
            precision={0}
            min={1}
            max={999}
            value={g.quantity || null}
            onChange={(n) => onChange(value.map((x) => (x === g ? { ...g, quantity: n ?? 0 } : x)))}
          />
          件
          <Button type="link" danger onClick={() => onChange(value.filter((x) => x !== g))}>
            移除
          </Button>
        </Flex>
      ))}
      {picking ? (
        <Picker
          single
          initial={[]}
          cancel={() => pick(false)}
          save={(items) => {
            setProduct(items[0]);
            pick(false);
          }}
        />
      ) : null}
      {product ? (
        <ChooseSku
          product={product}
          value={value}
          close={() => setProduct(undefined)}
          add={(g) => {
            onChange([...value, g]);
            setProduct(undefined);
          }}
        />
      ) : (
        <Button
          style={{ alignSelf: 'flex-start' }}
          type="dashed"
          disabled={value.length >= 20}
          onClick={() => pick(true)}
        >
          ＋ 添加赠品
        </Button>
      )}
    </Flex>
  );
}
function ChooseSku({
  product,
  value,
  add,
  close,
}: {
  product: Product;
  value: Gift[];
  add: (g: Gift) => void;
  close: () => void;
}) {
  const detail = useRouteQuery(
    catalogAdminProductDetail,
    { params: { id: product.id } },
    { refetchOnMount: 'always' },
  );
  return (
    <Flex gap={8} wrap>
      <Select
        aria-label="赠品规格"
        style={{ minWidth: 230 }}
        loading={detail.isFetching}
        placeholder={product.name + ' · 选择规格'}
        options={(detail.isFetching ? [] : (detail.data?.skus ?? [])).map((s) => ({
          value: s.id,
          label: (s.specText || '默认规格') + ' · 库存 ' + s.stock + ' · ' + formatMoney(s.price),
          disabled: !s.isVisible || !s.stock || value.some((g) => g.skuId === s.id),
        }))}
        onSelect={(id: string) => {
          const sku = detail.data?.skus.find((s) => s.id === id);
          if (sku) add({ skuId: id, name: product.name + ' ' + sku.specText, quantity: 1 });
        }}
      />
      <Button onClick={close}>取消</Button>
    </Flex>
  );
}
export type Assignments = Record<string, Gift[]>;
export function SkuDialog({
  product,
  value,
  save,
  cancel,
}: {
  product: Product;
  value: Assignments;
  save: (m: Assignments) => void;
  cancel: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const detail = useRouteQuery(
    catalogAdminProductDetail,
    { params: { id: product.id } },
    { refetchOnMount: 'always' },
  );
  const skus = detail.data?.skus.filter((s) => s.isVisible) ?? [];
  return (
    <Modal
      open
      width={780}
      title={'设置SKU赠品 · ' + product.name}
      onCancel={cancel}
      okText="确认设置"
      okButtonProps={{ disabled: !skus.length || detail.isFetching }}
      onOk={() => save(Object.fromEntries(skus.map((s) => [s.id, draft[s.id] ?? []])))}
    >
      <Spin spinning={detail.isFetching}>
        {skus.map((s: ProductSku) => (
          <Flex key={s.id} gap={24} style={{ padding: '16px 0', borderBottom: '1px solid #eee' }}>
            <div style={{ width: 200 }}>
              <strong>{s.specText || '默认规格'}</strong>
              <div>规格 ID {s.id}</div>
              <Typography.Text type="secondary">
                库存 {s.stock} · {formatMoney(s.price)}
              </Typography.Text>
            </div>
            <GiftLines
              value={draft[s.id] ?? []}
              onChange={(g) => setDraft({ ...draft, [s.id]: g })}
            />
          </Flex>
        ))}
      </Spin>
    </Modal>
  );
}
