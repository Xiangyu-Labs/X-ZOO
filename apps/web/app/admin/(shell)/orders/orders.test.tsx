import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  orderAdminDeleteMany,
  orderAdminDetail,
  orderAdminExport,
  orderAdminList,
  orderAdminStatistics,
} from '@shop/contracts/order/order.admin.contract';
import {
  adminOrderDetailExample,
  shipmentExample,
  adminOrderListItemExample,
  orderStatisticsExample,
  type AdminOrderListItem,
} from '@shop/contracts/order/order.fulfil.schemas';
import { expressCompanyPicker } from '@shop/contracts/shipping/shipping.express.contract';
import { expressCompanyListExample } from '@shop/contracts/shipping/schemas';

import { setApiFeedback } from '@/admin/api';
import { resetApiConfig } from '@/admin/api/config';
import { on, respondWithError, stubRoutes, type StubCall } from '@/test/api';
import { renderAdmin, testIdentity, zhName } from '@/test/render';

import { OrdersPage } from './orders';

const feedback = { error: vi.fn(), success: vi.fn() };

const navigation = vi.hoisted(() => ({
  replace: vi.fn(),
  search: '',
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: navigation.replace,
    push: vi.fn(),
    back: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => '/admin/orders',
  useSearchParams: () => new URLSearchParams(navigation.search),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));

const staff = {
  ...testIdentity,
  permissions: [
    'order:order:read',
    'order:order:delete',
    'order:order:export',
    'order:shipment:write',
    'refund:request:read',
  ],
};

function stubApi(
  rows: AdminOrderListItem[] = [adminOrderListItemExample],
  { exportFails = false, statsFail = false, hasShipment = false } = {},
): StubCall[] {
  return stubRoutes([
    on(orderAdminStatistics, () =>
      statsFail
        ? respondWithError(500, { code: 'INTERNAL', message: '统计失败' })
        : orderStatisticsExample,
    ),
    on(orderAdminList, { items: rows, total: rows.length, page: 1, pageSize: 20 }),
    on(orderAdminExport, () =>
      exportFails
        ? respondWithError(422, { code: 'VALIDATION_FAILED', message: '筛选条件无效' })
        : {
            filename: '订单.csv',
            contentType: 'text/csv' as const,
            content: '',
            rowCount: 0,
            truncated: false,
          },
    ),
    on(orderAdminDeleteMany, { deleted: 1, skippedIds: ['9003'] }),
    // The 发货 / 物流详情 drawer reads the same detail as the order page.
    on(
      orderAdminDetail,
      hasShipment
        ? { ...adminOrderDetailExample, shipments: [shipmentExample] }
        : adminOrderDetailExample,
    ),
    on(expressCompanyPicker, expressCompanyListExample),
  ]);
}

const row = (patch: Partial<AdminOrderListItem>): AdminOrderListItem => ({
  ...adminOrderListItemExample,
  ...patch,
});

beforeEach(() => {
  navigation.replace.mockClear();
  navigation.search = '';
  feedback.error.mockClear();
  feedback.success.mockClear();
  // What `ApiFeedbackBridge` installs in the real shell: the toasts.
  setApiFeedback(feedback);
});

afterEach(() => {
  setApiFeedback(null);
  resetApiConfig();
});

describe('订单列表', () => {
  it('批量删除 says how many were deleted and how many were skipped', async () => {
    stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);

    await userEvent.click(
      screen.getByRole('checkbox', { name: `选择订单 ${adminOrderListItemExample.orderNo}` }),
    );
    await userEvent.click(await screen.findByRole('button', { name: zhName('批量删除') }));
    await userEvent.click(await screen.findByRole('button', { name: zhName('确定') }));

    await waitFor(() =>
      expect(feedback.success).toHaveBeenCalledWith(
        '已删除 1 个订单，跳过 1 个未完成或有售后在处理的订单',
      ),
    );
  });

  it('shows the work queue only to a role that may read 订单统计', async () => {
    const calls = stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);
    expect(screen.queryByText('近 30 天实付')).toBeNull();
    expect(calls.some((call) => call.url.includes('/admin-api/orders/statistics'))).toBe(false);
    expect(feedback.error).not.toHaveBeenCalled();
  });

  it('a role with 订单统计 sees the work queue', async () => {
    const calls = stubApi();
    renderAdmin(<OrdersPage />, {
      identity: { ...staff, permissions: [...staff.permissions, 'order:stats:read'] },
    });
    expect(await screen.findByText('近 30 天实付')).toBeInTheDocument();
    expect(calls.some((call) => call.url.includes('/admin-api/orders/statistics'))).toBe(true);
  });

  it('a tab change goes back to page 1 and keeps the tab in the URL', async () => {
    navigation.search = 'page=3';
    stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);

    await userEvent.click(screen.getByRole('tab', { name: zhName('售后中') }));

    expect(navigation.replace).toHaveBeenCalledWith('/admin/orders?page=1&tab=refunding', {
      scroll: false,
    });
  });

  it('clears stale status axes when selecting a tab and exports the actual list filters', async () => {
    navigation.search =
      'page=3&keyword=13800&status=completed&fulfillmentStatus=fulfilled&refundStatus=refunded&sort=paidAt:desc';
    const calls = stubApi([adminOrderListItemExample], { exportFails: true });
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);
    await userEvent.click(screen.getByRole('tab', { name: zhName('待付款') }));
    const changed = new URL(
      navigation.replace.mock.calls.at(-1)![0] as string,
      'https://shop.example',
    ).searchParams;
    expect(changed.get('page')).toBe('1');
    expect(changed.get('keyword')).toBe('13800');
    for (const key of ['status', 'fulfillmentStatus', 'refundStatus'])
      expect(changed.has(key)).toBe(false);
    await waitFor(() =>
      expect(
        calls
          .filter((c) => c.routeId === orderAdminList.id)
          .at(-1)
          ?.query.get('status'),
      ).toBe('pending_payment'),
    );
    await userEvent.click(screen.getByRole('button', { name: zhName('导出 CSV') }));
    await waitFor(() => expect(calls.some((c) => c.routeId === orderAdminExport.id)).toBe(true));
    const list = calls.filter((c) => c.routeId === orderAdminList.id).at(-1)!.query;
    const exported = calls.find((c) => c.routeId === orderAdminExport.id)!.query;
    for (const key of [
      'keyword',
      'status',
      'fulfillmentStatus',
      'refundStatus',
      'sortBy',
      'sortOrder',
    ]) {
      expect(exported.getAll(key)).toEqual(list.getAll(key));
    }
    expect(exported.has('page')).toBe(false);
    expect(exported.has('fulfillmentStatus')).toBe(false);
    expect(exported.has('refundStatus')).toBe(false);
  });

  it('follows the URL back to 全部 when the menu link drops the tab', async () => {
    navigation.search = 'tab=refunding';
    stubApi();
    const view = renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(zhName('售后中'));

    // The sidebar's /admin/orders carries no query string; the page stays
    // mounted, so the tab has to come back from the URL.
    navigation.search = '';
    view.rerender(<OrdersPage />);

    await waitFor(() =>
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(zhName('全部')),
    );
  });

  it('售后中 asks for orders with an open refund, not a refund-status roll-up', async () => {
    navigation.search = 'tab=refunding';
    const calls = stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);

    const list = calls.find((call) => call.routeId === orderAdminList.id);
    expect(list?.query.get('refunding')).toBe('true');
    expect(list?.query.has('refundStatus')).toBe(false);
  });

  it('the detail link carries the list it came from', async () => {
    navigation.search = 'tab=unshipped&page=2';
    stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });

    const link = await screen.findByRole('link', { name: adminOrderListItemExample.orderNo });
    expect(link.getAttribute('href')).toBe(
      `/admin/orders/${adminOrderListItemExample.id}?list=${encodeURIComponent('tab=unshipped&page=2')}`,
    );
  });

  it('a paid 拼团 order still forming is 拼团中, not 发货', async () => {
    stubApi([{ ...adminOrderListItemExample, kind: 'groupbuy', groupbuyTeamStatus: 'forming' }]);
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByText('拼团中')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
  });

  it('labels each order with its type', async () => {
    stubApi([
      row({ id: '9001', orderNo: 'NORMAL-1', kind: 'normal' }),
      row({ id: '9002', orderNo: 'GROUP-1', kind: 'groupbuy' }),
      row({ id: '9003', orderNo: 'PRESALE-1', kind: 'presale' }),
    ]);
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByText('普通')).toBeInTheDocument();
    expect(screen.getByText('拼团')).toBeInTheDocument();
    expect(screen.getByText('预售')).toBeInTheDocument();
  });

  it('shows 买家备注 under an order only when the buyer wrote one', async () => {
    stubApi([
      row({ id: '9001', orderNo: 'NOTE-1', buyerRemark: '请在工作日送达' }),
      row({ id: '9002', orderNo: 'BLANK-1', buyerRemark: '   ' }),
      row({ id: '9003', orderNo: 'NONE-1', buyerRemark: null }),
    ]);
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByText('请在工作日送达')).toBeInTheDocument();
    expect(screen.getAllByText('买家备注')).toHaveLength(1);
  });

  it('offers 发货 on a paid order that still has something to send', async () => {
    stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByRole('button', { name: zhName('发货') })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('物流详情') })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: zhName('售后详情') })).not.toBeInTheDocument();
  });

  it('offers 物流详情 once the order is shipped, and nothing after completion', async () => {
    stubApi([
      row({
        id: '9001',
        orderNo: 'SHIPPED-1',
        status: 'shipped',
        fulfillmentStatus: 'fulfilled',
        shippedAt: '2026-02-02T09:00:00+08:00',
      }),
    ]);
    const view = renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByRole('button', { name: zhName('物流详情') })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();

    view.unmount();
    stubApi([
      row({
        id: '9001',
        orderNo: 'COMPLETED-1',
        status: 'completed',
        fulfillmentStatus: 'fulfilled',
        shippedAt: '2026-02-02T09:00:00+08:00',
      }),
    ]);
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByText('COMPLETED-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('物流详情') })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: zhName('售后详情') })).not.toBeInTheDocument();
  });

  it('links 售后详情 to the after-sales list for that order', async () => {
    stubApi([row({ refundStatus: 'requested' })]);
    renderAdmin(<OrdersPage />, { identity: staff });

    const link = await screen.findByRole('link', { name: zhName('售后详情') });
    expect(link).toHaveAttribute(
      'href',
      `/admin/trade/refunds?keyword=${encodeURIComponent(adminOrderListItemExample.orderNo)}`,
    );
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('物流详情') })).not.toBeInTheDocument();
  });

  it('offers no action on 待付款 and 已退款', async () => {
    stubApi([
      row({
        id: '9001',
        orderNo: 'UNPAID-1',
        status: 'pending_payment',
        paidAmount: null,
        paidAt: null,
        payExpiresAt: '2026-02-01T10:30:00+08:00',
      }),
      row({ id: '9002', orderNo: 'REFUNDED-1', status: 'refunded', refundStatus: 'refunded' }),
    ]);
    renderAdmin(<OrdersPage />, { identity: staff });

    expect(await screen.findByText('UNPAID-1')).toBeInTheDocument();
    expect(screen.getByText('REFUNDED-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('物流详情') })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: zhName('售后详情') })).not.toBeInTheDocument();
  });

  it('keeps the list when statistics fail and offers an independent retry, not four zeros', async () => {
    stubApi(undefined, { statsFail: true });
    renderAdmin(<OrdersPage />, {
      identity: { ...staff, permissions: [...staff.permissions, 'order:stats:read'] },
    });
    expect(await screen.findByText('统计暂不可用')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试统计' })).toBeInTheDocument();
    expect(
      [...document.querySelectorAll('.ant-statistic-content')]
        .slice(0, 4)
        .map((node) => node.textContent),
    ).toEqual(['—', '—', '—', '—']);
    expect(screen.getByRole('button', { name: zhName('发货') })).toBeInTheDocument();
  });

  it('waits for a successful fresh order read before exposing cached quantities for dispatch', async () => {
    let fail = true;
    stubRoutes([
      on(orderAdminList, { items: [adminOrderListItemExample], total: 1, page: 1, pageSize: 20 }),
      on(orderAdminDetail, () =>
        fail
          ? respondWithError(500, { code: 'INTERNAL', message: '订单刷新失败' })
          : adminOrderDetailExample,
      ),
      on(expressCompanyPicker, expressCompanyListExample),
    ]);
    const { queryClient } = renderAdmin(<OrdersPage />, { identity: staff });
    queryClient.setQueryData(
      [orderAdminDetail.id, { params: { id: adminOrderListItemExample.id } }],
      adminOrderDetailExample,
    );
    await userEvent.click(await screen.findByRole('button', { name: zhName('发货') }));
    expect(await screen.findByText('订单刷新失败')).toBeInTheDocument();
    expect(screen.queryByText('发货方式')).toBeNull();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: zhName('重试') }));
    expect(await screen.findByText('发货方式')).toBeInTheDocument();
  });

  it('opens the shipping form from the list', async () => {
    stubApi();
    renderAdmin(<OrdersPage />, { identity: staff });

    await userEvent.click(await screen.findByRole('button', { name: zhName('发货') }));

    expect(await screen.findByText('发货方式')).toBeInTheDocument();
  });

  it('opens the shipment list for 物流详情 without offering 发货', async () => {
    stubApi(
      [
        row({
          status: 'shipped',
          fulfillmentStatus: 'fulfilled',
          shippedAt: '2026-02-02T09:00:00+08:00',
        }),
      ],
      { hasShipment: true },
    );
    renderAdmin(<OrdersPage />, { identity: staff });

    await userEvent.click(await screen.findByRole('button', { name: zhName('物流详情') }));

    expect(await screen.findByText('物流信息')).toBeInTheDocument();
    expect(screen.getByText(shipmentExample.shipmentNo)).toBeInTheDocument();
    expect(screen.queryByText('修改物流')).toBeNull();
    expect(screen.queryByText('撤销发货')).toBeNull();
    expect(screen.queryByText('发货方式')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: zhName('发货') })).not.toBeInTheDocument();
  });

  it('exports with the filter bar applied and shows a refused export', async () => {
    navigation.search = 'keyword=13800';
    const calls = stubApi([adminOrderListItemExample], { exportFails: true });
    renderAdmin(<OrdersPage />, { identity: staff });
    await screen.findByText(adminOrderListItemExample.orderNo);

    await userEvent.click(screen.getByRole('button', { name: zhName('导出 CSV') }));

    await waitFor(() =>
      expect(feedback.error).toHaveBeenCalledWith(
        expect.objectContaining({ message: '筛选条件无效' }),
      ),
    );
    const exported = calls.find((call) => call.routeId === orderAdminExport.id);
    expect(exported?.query.get('keyword')).toBe('13800');
  });
});
