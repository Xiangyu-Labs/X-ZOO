'use client';

import { statsProductExport, statsProducts } from '@shop/contracts/stats/stats.admin.contract';

import { useNextUrlState } from '@/admin/kit/table/url-state';
import { useRouteQuery } from '@/admin/api/hooks';
import {
  ProductRankingTable,
  shownWindow,
  StatsExportButton,
  StatsPageFrame,
  useStatsRange,
} from '@/admin/stats';

/**
 * 商品统计 — the funnel (浏览 → 加购 → 下单 → 支付) and the ranking.
 *
 * 加购件数 counts `cart` product events, written in the same transaction as
 * the cart row. `cart_items` is not a substitute, because the row is deleted
 * when the order is placed.
 */
export function ProductStatsPage() {
  const url = useNextUrlState();
  const range = useStatsRange(url);
  const sort = url.read('sortBy') === 'paidQuantity' ? 'paidQuantity' : 'paidAmount';
  const { data, isPending } = useRouteQuery(statsProducts, { query: range.query });

  return (
    <StatsPageFrame
      subTitle="收藏只统计期间新增且仍保留的记录；转化须在本期浏览并购买同一商品。已清除的浏览记录不计入。"
      range={range}
      data={data}
      loading={isPending}
      metricColumns={4}
      chartTitle="商品趋势"
    >
      {data ? (
        <ProductRankingTable
          key={sort}
          defaultSort={sort}
          query={shownWindow(data) ?? range.query}
          extra={({ sortBy, limit }) => (
            <StatsExportButton
              period={data}
              route={statsProductExport}
              query={{ ...range.query, sortBy, limit }}
              permission="stats:product:export"
              label="导出商品统计"
            />
          )}
        />
      ) : null}
    </StatsPageFrame>
  );
}
