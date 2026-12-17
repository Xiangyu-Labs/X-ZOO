'use client';

import { DownloadOutlined } from '@ant-design/icons';
import { App, Button } from 'antd';
import { useState } from 'react';
import type { StatsExportResult } from '@shop/contracts/stats/schemas';

import { callRoute } from '@/admin/api/call-route';
import { presentApiError } from '@/admin/api/error-presenter';
import type { AnyRouteDef } from '@/admin/api/contracts';
import { downloadCsv } from '@/admin/kit/csv';
import { Can } from '@/admin/session/can';
import { shownWindow } from './use-stats-range';

/**
 * 导出 CSV.
 *
 * The route answers with the CSV *text* inside a JSON envelope — `handle()`
 * validates every response against its contract, so a route cannot stream a
 * file. The download is assembled here, with a BOM, because Excel on
 * Windows reads a BOM-less UTF-8 CSV as GBK and turns every Chinese column
 * heading into mojibake.
 *
 * The two exports behave differently on purpose and the button says which
 * happened: a ranking truncates (`truncated`), a time series refuses with
 * `STATS_EXPORT_TOO_LARGE`. The call is made here rather than through a query
 * hook, so the failure is handed to the presenter here too — before, it was
 * an unhandled rejection and the button simply stopped spinning.
 */
export function StatsExportButton({
  route,
  query,
  period,
  permission,
  label = '导出 CSV',
}: {
  route: AnyRouteDef;
  query: Record<string, unknown>;
  period: { from: string; to: string } | undefined;
  permission: string;
  label?: string;
}) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const snapshot = shownWindow(period);

  const download = async () => {
    if (!snapshot || busy) return;
    setBusy(true);
    try {
      const result = (await callRoute(route, {
        query: { ...query, ...snapshot },
      } as never)) as StatsExportResult;
      downloadCsv(result.filename, result.content);
      if (result.truncated) {
        message.warning(`导出已截断到 ${result.rowCount} 行，请缩小时间范围`);
      } else {
        message.success(`已导出 ${result.rowCount} 行`);
      }
    } catch (error) {
      presentApiError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Can permission={permission}>
      <Button disabled={!snapshot} icon={<DownloadOutlined />} loading={busy} onClick={download}>
        {label}
      </Button>
    </Can>
  );
}
