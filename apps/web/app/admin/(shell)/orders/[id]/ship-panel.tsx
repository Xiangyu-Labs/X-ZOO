'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Empty, InputNumber, Space, Table, Typography } from 'antd';
import {
  orderAdminCancelShipment,
  orderAdminDetail,
  orderAdminList,
  orderAdminShip,
  orderAdminShipmentTracking,
  orderAdminShipments,
  orderAdminStatistics,
  orderAdminTimeline,
  orderAdminUpdateShipment,
} from '@shop/contracts/order/order.admin.contract';
import { expressCompanyPicker } from '@shop/contracts/shipping/shipping.express.contract';
import {
  shipBody,
  shipmentUpdateBody,
  type AdminOrderDetail,
  type Shipment,
} from '@shop/contracts/order/order.fulfil.schemas';

import { useRouteQuery } from '@/admin/api';
import { ConfirmButton } from '@/admin/kit/confirm-button';
import { InstantText } from '@/admin/kit/instant-text';
import { LoadFailure } from '@/admin/kit/load-failure';
import { ModalForm, useFormModal } from '@/admin/kit/form/modal-form';
import { StatusTag } from '@/admin/kit/status-tag';
import { Can } from '@/admin/session';

import { shippableOrder, teamForming } from '../order-actions';
import { DELIVERY_MODE, SHIPMENT_STATUS } from '../order-enums';

/**
 * 发货 and what has already gone out.
 *
 * The only screen in the console with a real decision in it, so it is worth
 * saying what it is *not*: there is no 拆单. A partial dispatch is one more
 * `shipments` row covering some of the lines; the order never grows a child.
 * The quantity boxes below are bounded by `quantity - shipped - refunded`, and
 * the same bound is in the WHERE of the UPDATE the server runs, so a refund
 * approved while this form was open loses nothing — the server simply refuses
 * that line.
 */
export function ShipPanel({
  id,
  order,
  loading,
  mode = 'ship',
  autoOpenShip = false,
}: {
  id: string;
  order: AdminOrderDetail | null;
  loading: boolean;
  /**
   * `ship` is the order page's panel and the list's 发货 drawer. `logistics` is
   * the read-only view the list opens for 物流详情: the same shipment rows and
   * courier feed, without a 发货 button or the paid-order warnings.
   */
  mode?: 'ship' | 'logistics' | undefined;
  /** The list's 发货 action opens the form directly; the order page does not. */
  autoOpenShip?: boolean | undefined;
}) {
  const shipModal = useFormModal<AdminOrderDetail>();
  const operationKey = useRef<string | null>(null);
  const editModal = useFormModal<Shipment>();
  const companies = useRouteQuery(
    expressCompanyPicker,
    {},
    { enabled: shipModal.open || editModal.open },
  );
  const [lines, setLines] = useState<Record<string, number>>({});
  const editing = editModal.record;

  const outstanding = useMemo(
    () =>
      (order?.items ?? [])
        .map((item) => ({
          item,
          remaining: Math.max(
            0,
            item.quantity -
              item.shippedQuantity -
              item.refundedQuantity +
              (item.refundedShippedQuantity ?? 0),
          ),
        }))
        .filter(
          (entry) =>
            entry.remaining > 0 &&
            (entry.item.productKind === 'physical' || entry.item.productKind === 'virtual_manual'),
        ),
    [order],
  );

  const quantityChanged =
    shipModal.open &&
    shipModal.record &&
    order &&
    remainingRevision(shipModal.record) !== remainingRevision(order);
  const isLogistics = mode === 'logistics';

  // 拼团 not yet 成团: the server refuses the dispatch, so the button is not offered.
  const waitingForTeam = order !== null && teamForming(order);

  const shippable = !loading && !isLogistics && order !== null && shippableOrder(order);

  // The list's 发货 action opens the drawer; the operator should land in the
  // form, not on a second button that says the same thing. The drawer remounts
  // this panel for every open, so a ref is enough to open it once.
  const autoOpened = useRef(false);
  const showShipModal = shipModal.show;
  useEffect(() => {
    if (!autoOpenShip || order === null || !shippable || autoOpened.current) return;
    autoOpened.current = true;
    operationKey.current = crypto.randomUUID();

    showShipModal(order);
  }, [autoOpenShip, order, shippable, showShipModal]);

  // 发货 / 撤销发货 change the list's 待发货 and 待收货 counters too.
  const invalidate = [
    orderAdminShipmentTracking,
    orderAdminDetail,
    orderAdminShipments,
    orderAdminTimeline,
    orderAdminList,
    orderAdminStatistics,
  ];

  // Every quantity set to 0 would send an empty `lines`, which the server reads
  // as 「剩余全部发出」 — the opposite of what the operator typed.
  const hasPhysical = outstanding.some((entry) => entry.item.productKind === 'physical');
  const quantityFor = (entry: (typeof outstanding)[number]) =>
    lines[entry.item.id] ??
    (hasPhysical && entry.item.productKind === 'virtual_manual' ? 0 : entry.remaining);
  const selected = outstanding.filter((entry) => quantityFor(entry) > 0);
  const virtualSelected = selected.some((entry) => entry.item.productKind === 'virtual_manual');
  const physicalSelected = selected.some((entry) => entry.item.productKind === 'physical');
  const shipSchema = useMemo(
    () =>
      shipBody
        .refine(() => virtualSelected || physicalSelected, {
          message: '至少发出一件商品',
          path: ['lines'],
        })
        .refine(
          (body) => (body.deliveryMode === 'virtual' ? !physicalSelected : !virtualSelected),
          { message: '请将实物和虚拟商品分开发货，并选择对应的发货方式', path: ['lines'] },
        ),
    [virtualSelected, physicalSelected],
  );

  return (
    <Card
      size="small"
      title={isLogistics ? '物流信息' : '发货'}
      loading={loading}
      extra={
        !isLogistics && shippable ? (
          <Can permission="order:shipment:write">
            <Button
              type="primary"
              onClick={() => {
                setLines({});
                operationKey.current = crypto.randomUUID();
                shipModal.show(order);
              }}
            >
              发货
            </Button>
          </Can>
        ) : null
      }
    >
      {!isLogistics && order && order.status === 'paid' && waitingForTeam ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            order.groupbuyTeamStatus === 'forming'
              ? '拼团中，成团后才能发货'
              : '拼团未成功，不能发货'
          }
          description={
            order.groupbuyTeamStatus === 'forming'
              ? '未成团的订单会自动退款。'
              : '这笔订单会按拼团失败退款。'
          }
        />
      ) : null}

      {!isLogistics && order && order.status === 'paid' && !waitingForTeam && !shippable ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="没有可以手动发货的商品"
          description="卡密和优惠券商品由系统在支付后自动发货，不走这个按钮。"
        />
      ) : null}

      {order && order.shipments.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有发货记录" />
      ) : (
        <Table<Shipment>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={order?.shipments ?? []}
          expandable={{
            expandedRowRender: (row) => (
              <Space direction="vertical" size={2}>
                {row.lines.map((line) => (
                  <Typography.Text key={line.orderItemId} type="secondary">
                    {line.productName} {line.specText} × {line.quantity}
                  </Typography.Text>
                ))}
                {row.virtualContent ? (
                  <Typography.Paragraph type="secondary" style={{ whiteSpace: 'pre-wrap' }}>
                    {row.virtualContent}
                  </Typography.Paragraph>
                ) : null}
              </Space>
            ),
          }}
          columns={[
            {
              // 发货时间 rides under the number: the drawer is 960 wide, and a
              // column of its own left 物流 too narrow for a waybill number,
              // let alone the courier feed.
              title: '发货单号 / 时间',
              key: 'shipmentNo',
              width: 190,
              render: (_value: unknown, row: Shipment) => (
                <Space direction="vertical" size={0}>
                  <Typography.Text>{row.shipmentNo}</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    <InstantText value={row.dispatchedAt} />
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '方式',
              dataIndex: 'deliveryMode',
              width: 100,
              render: (value: Shipment['deliveryMode']) => (
                <StatusTag value={value} map={DELIVERY_MODE} />
              ),
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 90,
              render: (value: Shipment['status']) => (
                <StatusTag value={value} map={SHIPMENT_STATUS} />
              ),
            },
            {
              title: '物流',
              key: 'tracking',
              render: (_value: unknown, row: Shipment) =>
                row.trackingNo ? (
                  <Space direction="vertical" size={2} style={{ width: '100%' }}>
                    <Typography.Text>{row.expressCompanyName ?? '—'}</Typography.Text>
                    <Typography.Text copyable style={{ wordBreak: 'break-all' }}>
                      {row.trackingNo}
                    </Typography.Text>
                    <TrackingLink
                      key={JSON.stringify([row.id, row.expressCompanyId, row.trackingNo])}
                      shipmentId={row.id}
                    />
                  </Space>
                ) : (
                  <Typography.Text type="secondary">
                    {row.courierName ? `${row.courierName} ${row.courierPhone ?? ''}` : '—'}
                  </Typography.Text>
                ),
            },
            {
              title: '操作',
              key: 'actions',
              width: 140,
              render: (_value: unknown, row: Shipment) =>
                !isLogistics && row.status === 'dispatched' ? (
                  <Can permission="order:shipment:write">
                    <Space size={0}>
                      {row.deliveryMode === 'virtual' ? null : (
                        <Button type="link" size="small" onClick={() => editModal.show(row)}>
                          修改物流
                        </Button>
                      )}
                      {order?.status === 'paid' &&
                      (row.cancellable ?? row.deliveryMode !== 'virtual') ? (
                        <ConfirmButton
                          route={orderAdminCancelShipment}
                          input={{ params: { id: row.id }, body: {} }}
                          title={`确认撤销发货单 ${row.shipmentNo}？`}
                          description="单上的商品回到待发货，可以重新发货。整单都已发出后不能撤销，运单填错请用「修改物流」。"
                          invalidate={invalidate}
                          successMessage="已撤销"
                          buttonProps={{ type: 'link', size: 'small', danger: true }}
                        >
                          撤销
                        </ConfirmButton>
                      ) : null}
                    </Space>
                  </Can>
                ) : null,
            },
          ]}
        />
      )}

      <ModalForm
        {...shipModal.props}
        readOnly={!shippable || !!quantityChanged}
        header={
          quantityChanged ? (
            <Alert type="warning" message="数量已变化，请关闭并重新打开发货单核对数量" />
          ) : undefined
        }

        title="发货"
        schema={shipSchema}
        columns={2}
        initialValues={{ deliveryMode: hasPhysical ? 'express' : 'virtual', lines: [] }}
        fields={[
          {
            kind: 'radio',
            name: 'deliveryMode',
            label: '发货方式',
            optionType: 'button',
            span: 24,
            options: [
              { value: 'express', label: '快递发货' },
              { value: 'merchant_delivery', label: '商家配送' },
              { value: 'virtual', label: '虚拟发货' },
            ],
          },
          {
            kind: 'select',
            name: 'expressCompanyId',
            label: '物流公司',
            visibleWhen: (values) => values.deliveryMode === 'express',
            options: (companies.data?.items ?? []).map((company) => ({
              value: company.id,
              label: company.name,
            })),
          },
          {
            kind: 'text',
            name: 'trackingNo',
            label: '运单号',
            visibleWhen: (values) => values.deliveryMode === 'express',
          },
          {
            kind: 'text',
            name: 'courierName',
            label: '配送人',
            visibleWhen: (values) => values.deliveryMode === 'merchant_delivery',
          },
          {
            kind: 'text',
            name: 'courierPhone',
            label: '配送电话',
            visibleWhen: (values) => values.deliveryMode === 'merchant_delivery',
          },
          {
            kind: 'textarea',
            name: 'virtualContent',
            label: '发货内容',
            span: 24,
            rows: 3,
            visibleWhen: (values) => values.deliveryMode === 'virtual',
            help: '买家会看到这段文字。卡密和优惠券商品不走这里，系统已经自动发过了。',
          },
          {
            kind: 'custom',
            name: 'lines',
            label: '发货商品',
            span: 24,
            help: '实物和虚拟商品请分开发货，自动发放的卡密和券无需勾选。',
            render: () => (
              <Table
                rowKey={(entry) => entry.item.id}
                size="small"
                pagination={false}
                dataSource={outstanding}
                columns={[
                  {
                    title: '商品',
                    key: 'name',
                    render: (_value: unknown, entry: (typeof outstanding)[number]) => (
                      <Typography.Text ellipsis>
                        {entry.item.productName} {entry.item.specText}
                      </Typography.Text>
                    ),
                  },
                  {
                    title: '待发',
                    key: 'remaining',
                    width: 80,
                    render: (_value: unknown, entry: (typeof outstanding)[number]) =>
                      entry.remaining,
                  },
                  {
                    title: '本次发货',
                    key: 'quantity',
                    width: 140,
                    render: (_value: unknown, entry: (typeof outstanding)[number]) => (
                      <InputNumber
                        min={0}
                        max={entry.remaining}
                        value={quantityFor(entry)}
                        onChange={(value) =>
                          setLines((current) => ({
                            ...current,
                            [entry.item.id]: Number(value ?? 0),
                          }))
                        }
                      />
                    ),
                  },
                ]}
              />
            ),
          },
        ]}
        route={orderAdminShip}
        toInput={(values) => ({
          params: { id },
          body: {
            ...values,
            operationKey: operationKey.current ?? undefined,
            lines: outstanding
              .map((entry) => ({
                orderItemId: entry.item.id,
                quantity: quantityFor(entry),
              }))
              // A line set to zero is simply not in this dispatch. Sending
              // every line at its full remaining quantity would be the same as
              // an empty list, so we keep the payload honest instead.
              .filter((line) => line.quantity > 0),
          },
        })}
        invalidate={invalidate}
        successMessage="已发货"
      />

      <ModalForm
        {...editModal.props}
        readOnly={loading || isLogistics}

        title="修改物流"
        schema={shipmentUpdateBody}
        initialValues={
          editing
            ? editing.deliveryMode === 'express'
              ? {
                  ...(editing.expressCompanyId
                    ? { expressCompanyId: editing.expressCompanyId }
                    : {}),
                  ...(editing.trackingNo ? { trackingNo: editing.trackingNo } : {}),
                }
              : {
                  ...(editing.courierName ? { courierName: editing.courierName } : {}),
                  ...(editing.courierPhone ? { courierPhone: editing.courierPhone } : {}),
                }
            : undefined
        }
        fields={
          editing?.deliveryMode === 'merchant_delivery'
            ? [
                { kind: 'text', name: 'courierName', label: '配送人' },
                { kind: 'text', name: 'courierPhone', label: '配送电话' },
              ]
            : [
                {
                  kind: 'select',
                  name: 'expressCompanyId',
                  label: '物流公司',
                  options: (companies.data?.items ?? []).map((company) => ({
                    value: company.id,
                    label: company.name,
                  })),
                },
                { kind: 'text', name: 'trackingNo', label: '运单号' },
              ]
        }
        route={orderAdminUpdateShipment}
        toInput={(values) => ({ params: { id: editing?.id ?? '' }, body: values })}
        invalidate={invalidate}
        successMessage="物流信息已更新"
      />
    </Card>
  );
}

function remainingRevision(order: AdminOrderDetail) {
  return JSON.stringify(
    order.items.map((row) => [
      row.id,
      row.quantity,
      row.shippedQuantity,
      row.refundedQuantity,
      row.refundedShippedQuantity,
    ]),
  );
}

/** The courier feed. `available: false` while no tracking provider is registered. */
function TrackingLink({ shipmentId }: { shipmentId: string }) {
  // The parent remounts on a carrier or waybill change. Keep the identifier
  // out of Query's cache keys; a late answer belongs to the previous observer.
  const viewKey = useId();
  const [open, setOpen] = useState(false);
  const tracking = useRouteQuery(
    orderAdminShipmentTracking,
    { params: { id: shipmentId } },
    { enabled: open, presentError: false, viewKey, gcTime: 0 },
  );

  if (!open) {
    return (
      <Button type="link" size="small" onClick={() => setOpen(true)}>
        查物流
      </Button>
    );
  }
  if (tracking.isPending) return <Typography.Text type="secondary">查询中…</Typography.Text>;
  if (tracking.isError) {
    return <LoadFailure error={tracking.error} onRetry={() => tracking.refetch()} />;
  }
  if (!tracking.data?.available) {
    if (tracking.data?.unavailable === 'temporary')
      return (
        <Space direction="vertical" size={2}>
          <Typography.Text type="secondary">物流查询暂不可用，请稍后刷新</Typography.Text>
          <Button
            type="link"
            size="small"
            loading={tracking.isFetching}
            onClick={() => tracking.refetch()}
          >
            刷新物流
          </Button>
        </Space>
      );
    return <Typography.Text type="secondary">未接入物流查询</Typography.Text>;
  }
  if (tracking.data.traces.length === 0) {
    return <Typography.Text type="secondary">暂无物流轨迹</Typography.Text>;
  }
  // Time on its own line above the event: side by side, a long 「快件已到达…」
  // wrapped under the timestamp and the column read as one block of text.
  return (
    <Space direction="vertical" size={6} style={{ width: '100%' }}>
      {tracking.data.traces.map((trace, index) => (
        <div key={`${trace.at}-${index}`}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            <InstantText value={trace.at} />
          </Typography.Text>
          <br />
          {index === 0 ? (
            <Typography.Text>{trace.context}</Typography.Text>
          ) : (
            <Typography.Text type="secondary">{trace.context}</Typography.Text>
          )}
        </div>
      ))}
    </Space>
  );
}
