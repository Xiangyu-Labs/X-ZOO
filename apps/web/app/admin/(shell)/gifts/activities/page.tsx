'use client';
import { useNextUrlState } from '@/admin/kit/table/url-state';
import Link from 'next/link';
import { Button, Card, Flex, Tag, Tabs, Typography } from 'antd';
import { giftList, giftStop } from '@shop/contracts/catalog/catalog.gifts.contract';
import type { giftRow } from '@shop/contracts/catalog/gifts';
import { PageContainer } from '@/admin/kit/page-container';
import { CrudTable } from '@/admin/kit/table/crud-table';
import { ConfirmButton } from '@/admin/kit/confirm-button';
import { formatInstant } from '@/admin/kit/instant';
import { instantColumn } from '@/admin/kit/table/columns';
import { Can } from '@/admin/session/can';

type Row = typeof giftRow._output;
const states = { upcoming: '待开始', active: '进行中', ended: '已结束' };
const levels = { product: '商品级', sku: 'SKU级', count: '满件赠', amount: '满元赠' };
export default function Activities() {
  const url = useNextUrlState();
  const group = url.read('group') === 'threshold' ? 'threshold' : 'buy';
  return (
    <PageContainer>
      <Flex gap={16} wrap>
        {[
          { key: 'buy', name: '商品买赠', hint: '下单立享，多买多赠，可按规格配赠' },
          { key: 'threshold', name: '店铺满赠', hint: '指定商品满件或满额送赠品，最多五档' },
        ].map((c) => (
          <Card key={c.key} style={{ flex: '1 1 320px' }}>
            <Flex align="center" justify="space-between" gap={12}>
              <div>
                <Typography.Title level={5}>{c.name}</Typography.Title>
                <Typography.Text type="secondary">{c.hint}</Typography.Text>
              </div>
              <Can permission="catalog:gift:write">
                <Can permission="catalog:product:read">
                  <Link href={'/admin/gifts/' + c.key}>
                    <Button type="primary" aria-label={'新建' + c.name}>
                      新建
                    </Button>
                  </Link>
                </Can>
              </Can>
            </Flex>
          </Card>
        ))}
      </Flex>
      <Tabs
        activeKey={group}
        onChange={(next) => url.write({ group: next, page: '1' })}
        items={[
          { key: 'buy', label: '商品买赠' },
          { key: 'threshold', label: '满赠及加赠' },
        ]}
      />
      <CrudTable
        route={giftList}
        fixedQuery={{ group }}
        filters={[
          { kind: 'text', name: 'keyword', label: '活动', placeholder: '活动名称或ID' },
          { kind: 'text', name: 'product', label: '商品', placeholder: '商品名称或ID' },
          {
            kind: 'select',
            name: 'state',
            label: '活动状态',
            options: Object.entries(states).map(([value, label]) => ({ value, label })),
          },
        ]}
        columns={[
          {
            title: '活动名称及ID',
            key: 'name',
            render: (_, r: Row) => (
              <div>
                {r.title}
                <div>
                  <Typography.Text type="secondary">ID {r.id}</Typography.Text>
                </div>
              </div>
            ),
          },
          {
            title: group === 'buy' ? '活动级别' : '赠品设置',
            key: 'settings',
            render: (_, r: Row) => (
              <div>
                <Tag>{levels[r.mode]}</Tag>
                {r.settings.map((s, i) => (
                  <div key={i}>{s}</div>
                ))}
              </div>
            ),
          },
          {
            title: '活动状态',
            key: 'state',
            render: (_, r: Row) => (
              <Tag
                color={r.state === 'active' ? 'green' : r.state === 'upcoming' ? 'blue' : 'default'}
              >
                {states[r.state]}
              </Tag>
            ),
          },
          {
            title: '活动时间',
            key: 'time',
            render: (_, r: Row) => (
              <div>
                {formatInstant(r.startsAt)}
                <br />至 {formatInstant(r.endsAt)}
              </div>
            ),
          },
          instantColumn<Row>({ title: '创建时间', dataIndex: 'createdAt' }),
          {
            title: '操作',
            key: 'actions',
            render: (_, r: Row) =>
              r.state !== 'ended' ? (
                <ConfirmButton
                  route={giftStop}
                  input={{ params: { id: r.id } }}
                  permission="catalog:gift:write"
                  title="确认结束该活动？结束后不可恢复。"
                  invalidate={[giftList]}
                  successMessage="活动已结束"
                  buttonProps={{ danger: true, type: 'link' }}
                >
                  结束
                </ConfirmButton>
              ) : (
                '—'
              ),
          },
        ]}
      />
    </PageContainer>
  );
}
