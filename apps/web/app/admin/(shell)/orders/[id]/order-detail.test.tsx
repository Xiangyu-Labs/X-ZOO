import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  orderAdminDetail,
  orderAdminRemark,
  orderAdminShip,
  orderAdminShipmentTracking,
  orderAdminTimeline,
  orderAdminUpdateAddress,
  orderAdminUpdateShipment,
} from '@shop/contracts/order/order.admin.contract';
import {
  adminOrderDetailExample,
  shipmentExample,
  shipmentTrackingExample,
  type AdminOrderDetail,
} from '@shop/contracts/order/order.fulfil.schemas';
import {
  refundAdminApplicable,
  refundAdminCreate,
} from '@shop/contracts/refund/refund.admin.contract';
import { adminRefundDetailExample, refundableItemsExample } from '@shop/contracts/refund/schemas';
import { expressCompanyPicker } from '@shop/contracts/shipping/shipping.express.contract';
import { cityTreeExample, expressCompanyListExample } from '@shop/contracts/shipping/schemas';
import { cityTreePublic } from '@shop/contracts/shipping/shipping.city.contract';

import { resetApiConfig } from '@/admin/api/config';
import { on, respondWithError, stubRoutes, type StubCall } from '@/test/api';
import { renderAdmin, testIdentity, zhName } from '@/test/render';

import { listHrefOf, OrderDetailPage } from './order-detail';

const staff = {
  ...testIdentity,
  permissions: ['order:order:read', 'order:order:write', 'order:shipment:write'],
};

function stubApi(
  order: AdminOrderDetail | 'missing' = adminOrderDetailExample,
  { timelineFails = false, trackingFails = false, temporary = false } = {},
): StubCall[] {
  return stubRoutes([
    on(orderAdminDetail, () =>
      order === 'missing'
        ? respondWithError(404, { code: 'ORDER_NOT_FOUND', message: '订单不存在' })
        : order,
    ),
    on(orderAdminTimeline, () =>
      timelineFails
        ? respondWithError(500, { code: 'INTERNAL', message: '操作记录加载失败' })
        : { items: [] },
    ),
    on(expressCompanyPicker, expressCompanyListExample),
    on(orderAdminShip, shipmentExample),
    on(orderAdminShipmentTracking, () =>
      trackingFails
        ? respondWithError(404, { code: 'ORDER_SHIPMENT_NOT_FOUND', message: '发货单不存在' })
        : {
            ...shipmentTrackingExample,
            available: false,
            state: 'unknown' as const,
            traces: [],
            ...(temporary ? { unavailable: 'temporary' as const } : {}),
          },
    ),
    on(orderAdminUpdateShipment, shipmentExample),
    on(orderAdminUpdateAddress, order === 'missing' ? adminOrderDetailExample : order),
    on(cityTreePublic, cityTreeExample),
    on(refundAdminApplicable, refundableItemsExample),
    // What the server froze: the agreed amount for a 仅退款, the goods' worth otherwise.
    on(refundAdminCreate, (call) => {
      const body = call.body as { kind: 'refund_only' | 'return_and_refund'; amount?: string };
      return {
        ...adminRefundDetailExample,
        kind: body.kind,
        status: 'approved' as const,
        returnStage:
          body.kind === 'refund_only' ? ('not_required' as const) : ('awaiting_shipment' as const),
        amount: body.amount ?? '99.00',
        initiatedByAdminId: '1',
        initiatedByAdminName: '店长',
      };
    }),
  ]);
}

afterEach(() => {
  resetApiConfig();
});

describe('订单详情', () => {
  it('返回 rebuilds the list the operator came from, and nothing else', () => {
    expect(listHrefOf('tab=unshipped&page=2')).toBe('/admin/orders?tab=unshipped&page=2');
    expect(listHrefOf(null)).toBe('/admin/orders');
    // Only ever a query on the order list: a path in `?list=` stays a query.
    expect(listHrefOf('//evil.example/x')).toMatch(/^\/admin\/orders\?/);
  });

  it('says the order failed to load instead of showing an empty page', async () => {
    stubApi('missing');
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    expect(await screen.findByText('订单加载失败')).toBeInTheDocument();
    expect(screen.getByText('订单不存在')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhName('重试') })).toBeInTheDocument();
  });

  it('says the operation log failed to load instead of showing an empty card', async () => {
    stubApi(adminOrderDetailExample, { timelineFails: true });
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    expect(await screen.findByText('操作记录加载失败')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhName('重试') })).toBeInTheDocument();
  });

  it('says the courier feed failed instead of claiming none is configured', async () => {
    const user = userEvent.setup();
    stubApi(
      { ...adminOrderDetailExample, status: 'shipped', shipments: [shipmentExample] },
      { trackingFails: true },
    );
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    await user.click(await screen.findByRole('button', { name: '查物流' }));

    expect(await screen.findByText('发货单不存在')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhName('重试') })).toBeInTheDocument();
    expect(screen.queryByText('未接入物流查询')).toBeNull();
  });

  it('distinguishes a temporarily unavailable courier feed from missing configuration', async () => {
    const calls = stubApi(
      { ...adminOrderDetailExample, status: 'shipped', shipments: [shipmentExample] },
      { temporary: true },
    );
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });
    await userEvent.click(await screen.findByRole('button', { name: '查物流' }));
    expect(await screen.findByText('物流查询暂不可用，请稍后刷新')).toBeInTheDocument();
    expect(screen.queryByText('未接入物流查询')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '刷新物流' }));
    await waitFor(() =>
      expect(calls.filter((r) => r.routeId === orderAdminShipmentTracking.id)).toHaveLength(2),
    );
  });

  it('names the tab after the order and links what the viewer may open', async () => {
    const item = adminOrderDetailExample.items[0]!;
    stubApi({ ...adminOrderDetailExample, refundStatus: 'partially_refunded' });
    renderAdmin(<OrderDetailPage id="9001" />, {
      identity: { ...staff, permissions: [...staff.permissions, 'catalog:product:read'] },
    });

    expect(await screen.findByRole('link', { name: item.productName })).toHaveAttribute(
      'href',
      `/admin/catalog/products/${item.productId}`,
    );
    await waitFor(() => expect(document.title).toContain(adminOrderDetailExample.orderNo));
    // No refund:request:read: the status is shown, not a link to a page that refuses them.
    expect(screen.getByText('部分退款').closest('a')).toBeNull();
  });

  it('修改地址 picks 省市区 from the tree and sends them as three names', async () => {
    const calls = stubApi({ ...adminOrderDetailExample, status: 'paid' });
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    await userEvent.click(await screen.findByRole('button', { name: '修改地址' }));
    const dialog = await screen.findByRole('dialog');
    // The address as it is now, in the picker.
    expect(within(dialog).getByText('浙江省 / 杭州市 / 西湖区')).toBeInTheDocument();

    const option = (name: string) =>
      waitFor(() => {
        const item = document.querySelector(`.ant-cascader-menu-item[title="${name}"]`);
        expect(item).not.toBeNull();
        return item as HTMLElement;
      });
    await userEvent.click(within(dialog).getByRole('combobox'));
    for (const name of ['北京', '北京市', '东城区']) await userEvent.click(await option(name));
    await userEvent.click(within(dialog).getByRole('button', { name: zhName('保存') }));

    await waitFor(() => {
      const put = calls.find((call) => call.routeId === orderAdminUpdateAddress.id);
      expect(put?.body).toMatchObject({ province: '北京', city: '北京市', district: '东城区' });
    });
  });

  it('a 拼团 order still forming offers no 发货', async () => {
    stubApi({ ...adminOrderDetailExample, kind: 'groupbuy', groupbuyTeamStatus: 'forming' });
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    expect(await screen.findByText('拼团中，成团后才能发货')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
  });

  it('every quantity at 0 is refused in the form, not sent as 「全部发出」', async () => {
    const calls = stubApi();
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    await userEvent.click(await screen.findByRole('button', { name: zhName('发货') }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByText('虚拟发货'));
    await userEvent.type(within(dialog).getByRole('textbox'), '已线下交付');
    const quantity = within(dialog).getByRole('spinbutton');
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '0');
    await userEvent.click(within(dialog).getByRole('button', { name: zhName('保存') }));

    expect(await within(dialog).findByText('至少发出一件商品')).toBeInTheDocument();
    expect(calls.some((call) => call.routeId === orderAdminShip.id)).toBe(false);
  });

  it('修改物流 corrects the waybill of a dispatched shipment', async () => {
    const calls = stubApi({
      ...adminOrderDetailExample,
      status: 'shipped',
      fulfillmentStatus: 'fulfilled',
      shipments: [shipmentExample],
    });
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    await userEvent.click(await screen.findByRole('button', { name: zhName('修改物流') }));
    const dialog = await screen.findByRole('dialog');
    const tracking = await within(dialog).findByDisplayValue(shipmentExample.trackingNo!);
    await userEvent.clear(tracking);
    await userEvent.type(tracking, 'SF9999999999999');
    await userEvent.click(within(dialog).getByRole('button', { name: zhName('保存') }));

    await waitFor(() => {
      const patch = calls.find((call) => call.routeId === orderAdminUpdateShipment.id);
      expect(patch?.params).toEqual({ id: shipmentExample.id });
      expect(patch?.body).toMatchObject({ trackingNo: 'SF9999999999999' });
    });
    // A fully shipped order cannot be un-shipped from here.
    expect(screen.queryByRole('button', { name: zhName('撤销') })).not.toBeInTheDocument();
  });

  describe('发起售后', () => {
    const reviewer = {
      ...staff,
      permissions: [...staff.permissions, 'refund:request:read', 'refund:request:review'],
    };
    const completed = {
      ...adminOrderDetailExample,
      status: 'completed' as const,
      fulfillmentStatus: 'fulfilled' as const,
    };

    it('is offered on a completed order to whoever may approve refunds, and only to them', async () => {
      stubApi(completed);
      const { unmount } = renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });
      expect(await screen.findByRole('button', { name: zhName('发起售后') })).toBeInTheDocument();
      unmount();

      stubApi(completed);
      renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });
      await screen.findByRole('button', { name: zhName('备注') });
      expect(screen.queryByRole('button', { name: zhName('发起售后') })).not.toBeInTheDocument();
    });

    it('is not offered on an order that collected nothing or gave it all back', async () => {
      for (const order of [
        { ...adminOrderDetailExample, status: 'cancelled' as const, paidAmount: null },
        { ...completed, status: 'refunded' as const, refundStatus: 'refunded' as const },
      ]) {
        stubApi(order);
        const { unmount } = renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });
        await screen.findByRole('button', { name: zhName('备注') });
        expect(screen.queryByRole('button', { name: zhName('发起售后') })).not.toBeInTheDocument();
        unmount();
      }
    });

    it('offers 退货退款 first and sends it without an amount', async () => {
      const calls = stubApi(completed);
      renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });

      await userEvent.click(await screen.findByRole('button', { name: zhName('发起售后') }));
      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText(/最多还能退/)).toBeInTheDocument();
      const kinds = within(dialog).getAllByRole('radio');
      expect(kinds.map((radio) => radio.closest('label')?.textContent)).toEqual([
        '退货退款',
        '退款（未收到货）',
      ]);
      expect(kinds[0]).toBeChecked();
      // A 退货退款 is worth its goods: nothing to type in.
      expect(within(dialog).queryByLabelText('退款金额')).not.toBeInTheDocument();

      // Nothing chosen yet: the form says so instead of sending an empty request.
      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));
      expect(await within(dialog).findByText('请选择要售后的商品和数量')).toBeInTheDocument();
      expect(await within(dialog).findByText('请填写售后原因')).toBeInTheDocument();

      const quantity = within(dialog).getByRole('spinbutton', { name: /售后数量/ });
      await userEvent.clear(quantity);
      await userEvent.type(quantity, '1');
      await userEvent.type(within(dialog).getByLabelText('售后原因'), '质量问题');
      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));

      await waitFor(() => {
        const post = calls.find((call) => call.routeId === refundAdminCreate.id);
        expect(post?.params).toEqual({ id: '9001' });
        expect(post?.body).toEqual({
          kind: 'return_and_refund',
          lines: [{ orderItemId: '7001', quantity: 1 }],
          reason: '质量问题',
          includeFreight: false,
        });
      });
      expect(await screen.findByText('已发起退货退款 ¥99.00，等待买家寄回')).toBeInTheDocument();
    });

    it('asks a 仅退款 for its amount, up to what the chosen lines are worth', async () => {
      const calls = stubApi(completed);
      renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });

      await userEvent.click(await screen.findByRole('button', { name: zhName('发起售后') }));
      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText(/最多还能退/);
      await userEvent.click(within(dialog).getByRole('radio', { name: '退款（未收到货）' }));

      const quantity = within(dialog).getByRole('spinbutton', { name: /售后数量/ });
      await userEvent.clear(quantity);
      await userEvent.type(quantity, '1');
      await userEvent.type(within(dialog).getByLabelText('售后原因'), '少发配件，协商退款');

      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));
      expect(await within(dialog).findByText('请填写退款金额')).toBeInTheDocument();

      const amount = within(dialog).getByLabelText('退款金额');
      await userEvent.type(amount, '120');
      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));
      expect(
        await within(dialog).findByText('不能超过所选商品的可退金额 ¥99.00'),
      ).toBeInTheDocument();

      await userEvent.clear(amount);
      await userEvent.type(amount, '20');
      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));

      await waitFor(() => {
        const post = calls.find((call) => call.routeId === refundAdminCreate.id);
        expect(post?.body).toEqual({
          kind: 'refund_only',
          lines: [{ orderItemId: '7001', quantity: 1 }],
          amount: '20.00',
          reason: '少发配件，协商退款',
          includeFreight: false,
        });
      });
      expect(await screen.findByText('已发起退款 ¥20.00，正在原路退回')).toBeInTheDocument();
    });

    it('takes a 仅退款 of ¥0 — a coupon paid for it, or the goods go back without money', async () => {
      const calls = stubApi(completed);
      renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });

      await userEvent.click(await screen.findByRole('button', { name: zhName('发起售后') }));
      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText(/最多还能退/);
      await userEvent.click(within(dialog).getByRole('radio', { name: '退款（未收到货）' }));
      const quantity = within(dialog).getByRole('spinbutton', { name: /售后数量/ });
      await userEvent.clear(quantity);
      await userEvent.type(quantity, '1');
      await userEvent.type(within(dialog).getByLabelText('售后原因'), '优惠券全额抵扣');
      await userEvent.type(within(dialog).getByLabelText('退款金额'), '0');
      await userEvent.click(within(dialog).getByRole('button', { name: zhName('确认发起') }));

      await waitFor(() => {
        const post = calls.find((call) => call.routeId === refundAdminCreate.id);
        expect(post?.body).toMatchObject({ kind: 'refund_only', amount: '0.00' });
      });
      // No money moves, and the toast does not say it does.
      expect(
        await screen.findByText('已发起售后，本次不退款（¥0.00），无需原路退回'),
      ).toBeInTheDocument();
    });

    it('hides 确认发起 while refundable items fail to load, and shows it after retry', async () => {
      let attempt = 0;
      stubRoutes([
        on(orderAdminDetail, completed),
        on(orderAdminTimeline, { items: [] }),
        on(expressCompanyPicker, expressCompanyListExample),
        on(refundAdminApplicable, () => {
          attempt += 1;
          if (attempt === 1) {
            return respondWithError(404, { code: 'REFUND_ORDER_NOT_FOUND', message: '订单不存在' });
          }
          return refundableItemsExample;
        }),
      ]);
      renderAdmin(<OrderDetailPage id="9001" />, { identity: reviewer });

      await userEvent.click(await screen.findByRole('button', { name: zhName('发起售后') }));
      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('订单不存在')).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: zhName('确认发起') })).toBeNull();

      await userEvent.click(within(dialog).getByRole('button', { name: zhName('重试') }));
      expect(
        await within(dialog).findByRole('button', { name: zhName('确认发起') }),
      ).toBeInTheDocument();
    });
  });

  it('displays Chinese platform label and allows clearing 商家备注', async () => {
    const remarked = { ...adminOrderDetailExample, adminRemark: '旧商家备注' };
    const calls = stubRoutes([
      on(orderAdminDetail, remarked),
      on(orderAdminTimeline, { items: [] }),
      on(expressCompanyPicker, expressCompanyListExample),
      on(orderAdminRemark, { ...remarked, adminRemark: null }),
    ]);
    renderAdmin(<OrderDetailPage id="9001" />, { identity: staff });

    expect(await screen.findByText('微信小程序')).toBeInTheDocument();
    expect(screen.queryByText('wechat-mini')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: zhName('备注') }));
    const dialog = await screen.findByRole('dialog');
    const textarea = within(dialog).getByLabelText('备注');
    await userEvent.clear(textarea);
    await userEvent.click(within(dialog).getByRole('button', { name: zhName('保存') }));

    await waitFor(() => {
      const post = calls.find((call) => call.routeId === orderAdminRemark.id);
      expect(post?.body).toEqual({ adminRemark: null });
    });
  });
});
