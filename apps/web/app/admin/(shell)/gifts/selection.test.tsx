import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import {
  catalogAdminProductList,
  catalogAdminProductDetail,
} from '@shop/contracts/catalog/catalog.product.admin.contract';
import {
  adminProductDetailExample as detail,
  adminProductListItemExample as row,
} from '@shop/contracts/catalog/schemas';
import { resetApiConfig } from '@/admin/api/config';
import { on, stubRoutes } from '@/test/api';
import { renderAdmin } from '@/test/render';
import { Picker, SkuDialog } from './selection';

afterEach(() => resetApiConfig());

it('limits the selection to 100 including products on other pages', async () => {
  const user = userEvent.setup();
  const initial = Array.from({ length: 99 }, (_, i) => ({
    id: String(i + 10),
    name: '活动商品' + i,
  }));
  const items = [row, { ...row, id: '2', name: '帆布包' }];
  const calls = stubRoutes([
    on(catalogAdminProductList, { items, page: 1, pageSize: 8, total: 2 }),
  ]);
  const save = vi.fn();
  renderAdmin(<Picker initial={initial} save={save} cancel={vi.fn()} />);
  await user.click(await screen.findByRole('checkbox', { name: /经典白T恤/ }));
  expect(screen.getByRole('checkbox', { name: /帆布包/ })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '确认选择' }));
  expect(save).toHaveBeenCalledWith([...initial, row]);
  expect(calls[0]?.url).toContain('kind=physical');
});

it('removes one SKU gift without changing the assignment of the other SKU', async () => {
  const user = userEvent.setup();
  stubRoutes([on(catalogAdminProductDetail, detail)]);
  const first = detail.skus[0]!.id,
    second = detail.skus[1]!.id;
  const gift = { skuId: '500', name: '杯垫', quantity: 2 };
  const save = vi.fn();
  renderAdmin(
    <SkuDialog
      product={row}
      value={{ [first]: [gift], [second]: [gift] }}
      save={save}
      cancel={vi.fn()}
    />,
  );
  await user.click((await screen.findAllByRole('button', { name: /移\s*除/ }))[0]!);
  await user.click(screen.getByRole('button', { name: '确认设置' }));
  expect(save).toHaveBeenCalledWith({ [first]: [], [second]: [gift] });
});
