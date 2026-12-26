'use client';
import { useState } from 'react';
import { Alert, Button, Flex, Modal, Typography, message } from 'antd';
import {
  catalogAdminProductCreate,
  catalogAdminProductList,
} from '@shop/contracts/catalog/catalog.product.admin.contract';
import { errorMessage, useInvalidateRoutes, useRouteMutation } from '@/admin/api';
import { parseSheet, template, type ImportRow } from './product-sheet';

export function ProductImport() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const create = useRouteMutation(catalogAdminProductCreate, { presentError: false });
  const invalidate = useInvalidateRoutes();
  async function download() {
    try {
      const url = URL.createObjectURL(
        new Blob([await template()], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = '商品导入模板.xlsx';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      void message.error('模板生成失败，请重试');
    }
  }
  async function read(file: File) {
    setRows([]);
    if (file.size > 2 * 1024 * 1024 || !file.name.toLowerCase().endsWith('.xlsx')) {
      void message.warning('请选择不超过 2 MB 的 .xlsx 表格');
      return;
    }
    setBusy(true);
    try {
      const { default: ExcelJS } = await import('exceljs');
      const workbook = await new ExcelJS.Workbook().xlsx.load(await file.arrayBuffer());
      const sheet = workbook.worksheets[0];
      const parsed = sheet ? parseSheet(sheet) : [];
      if (!parsed.length) void message.warning('表格中没有商品');
      setRows(parsed);
    } catch {
      void message.error('无法读取表格，请检查文件格式或重新下载模板');
    } finally {
      setBusy(false);
    }
  }
  const pending = rows.filter((r) => r.body && !r.created);
  async function submit() {
    setBusy(true);
    const result = [...rows];
    let added = 0;
    try {
      for (const row of pending) {
        const index = rows.indexOf(row);
        try {
          const saved = await create.mutateAsync({ body: row.body! });
          result[index] = { line: row.line, name: row.name, created: saved.id };
          added++;
        } catch (e) {
          result[index] = { ...row, issue: errorMessage(e, '导入失败，请检查商品信息') };
        }
        setRows([...result]);
      }
      if (added) await invalidate(catalogAdminProductList);
      void message.info(
        '本次已创建 ' + added + ' 个草稿，失败 ' + (pending.length - added) + ' 个',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        onClick={() => {
          setRows([]);
          setOpen(true);
        }}
      >
        Excel 批量导入
      </Button>
      <Modal
        open={open}
        width={760}
        title="批量导入商品"
        onCancel={() => {
          if (!busy) setOpen(false);
        }}
        cancelText="关闭"
        okText={'确认导入 ' + pending.length + ' 个草稿'}
        onOk={submit}
        confirmLoading={busy}
        okButtonProps={{ disabled: !pending.length || rows.some((r) => !r.body && !r.created) }}
        closable={!busy}
      >
        <Flex vertical gap={16}>
          <Alert
            type="info"
            showIcon
            title="每行一个单规格实物商品，前六列必填。运费模板留空为包邮。"
            description="每次最多 100 行，文件不超过 2 MB。只新建草稿，不覆盖已有商品。请核对后再上架。"
          />
          <Flex gap={16} align="center">
            <Button onClick={download}>下载模板</Button>
            <input
              type="file"
              disabled={busy}
              aria-label="选择商品表格"
              accept=".xlsx"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) return read(f);
              }}
            />
          </Flex>
          <div style={{ maxHeight: 360, overflowY: 'auto' }}>
            {rows.map((r) => (
              <Flex key={r.line} gap={8} justify="space-between" style={{ paddingBlock: 6 }}>
                <span>
                  第 {r.line} 行 {r.name}
                </span>
                {r.created ? (
                  <Typography.Text type="success">已创建草稿 · ID {r.created}</Typography.Text>
                ) : r.issue ? (
                  <Typography.Text type="danger">{r.issue}</Typography.Text>
                ) : (
                  <span>
                    ¥{r.body?.skus[0]?.price} 库存 {r.body?.skus[0]?.stock}
                  </span>
                )}
              </Flex>
            ))}
          </div>
        </Flex>
      </Modal>
    </>
  );
}
