import type { Worksheet } from 'exceljs';
import { adminProductForm, type AdminProductForm } from '@shop/contracts/catalog/schemas';
import { normaliseMoney } from '@/admin/kit/money';

export const headers = [
  '商品编码',
  '商品名称',
  '分类ID',
  '主图地址',
  '售价',
  '库存',
  '原价',
  '成本',
  '单位',
  '副标题',
  '条形码',
  '运费模板ID',
];
export type ImportRow = {
  line: number;
  name: string;
  body?: AdminProductForm;
  issue?: string;
  created?: string;
};

export async function template() {
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('商品', { views: [{ state: 'frozen', ySplit: 1 }] });
  headers.forEach((header, i) => {
    const col = sheet.getColumn(i + 1);
    col.header = header;
    col.width = [24, 32, 18, 50, 14, 14, 14, 14, 12, 32, 24, 18][i] ?? 20;
    col.numFmt = '@';
  });
  const first = sheet.getRow(1);
  first.height = 26;
  first.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  first.eachCell((c, i) => {
    c.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: i <= 6 ? 'FF1668DC' : 'FF48617D' },
    };
  });
  const help = book.addWorksheet('填写说明');
  help.getColumn(1).width = 100;
  for (const text of [
    '第一张表每行新建一个单规格实物商品，蓝色表头为必填项。最多 100 行。',
    '商品编码不可重复。编码、分类ID及条形码请保留文本格式，多个分类ID用英文逗号分隔。',
    '主图地址请填写 https 图片链接或本站以 / 开头的图片路径。',
    '金额以元为单位，最多两位小数。库存为非负整数。请填写实际数值，不使用公式。',
    '运费模板ID留空为包邮。导入只生成草稿，核对后再上架。',
  ])
    help.addRow([text]);
  return book.xlsx.writeBuffer();
}

export function parseSheet(sheet: Worksheet): ImportRow[] {
  if (!headers.every((name, i) => sheet.getCell(1, i + 1).text.trim() === name))
    return [{ line: 1, name: '表头', issue: '请使用最新模板并保留列顺序' }];
  if (sheet.rowCount > 101)
    return [{ line: 102, name: '行数', issue: '一次最多导入100行，请拆分文件' }];
  const rows: ImportRow[] = [];
  const seen = new Set<string>();
  sheet.eachRow((row, line) => {
    if (line === 1) return;
    const cells = headers.map((_, i) => row.getCell(i + 1));
    const [
      spu = '',
      name = '',
      categories = '',
      imageUrl = '',
      price = '',
      stock = '',
      originalPrice = '',
      cost = '',
      unitName,
      subtitle,
      barCode,
      shippingTemplateId,
    ] = cells.map((c) => c.text.trim());
    if (cells.every((c) => !c.text.trim())) return;
    const fail = (issue: string) => rows.push({ line, name, issue });
    if (
      cells.some(
        (c) =>
          c.value !== null &&
          typeof c.value !== 'number' &&
          typeof c.value !== 'string' &&
          !(typeof c.value === 'object' && 'hyperlink' in c.value),
      )
    )
      return fail('请填写文本或数字，不使用公式');
    if (!spu || !name || !categories || !imageUrl || !price || !stock)
      return fail('请填写前六列必填项');
    if (seen.has(spu)) return fail('商品编码重复');
    seen.add(spu);
    if (!/^(?:https:\/\/[^/\s]+\/|\/(?!\/))\S+$/i.test(imageUrl))
      return fail('请填写有效的主图地址');
    if (!/^\d+$/.test(stock)) return fail('库存须为非负整数');
    if ([price, originalPrice, cost].some((v) => v && !/^\d{1,10}(?:\.\d{1,2})?$/.test(v)))
      return fail('金额须为非负数字，最多两位小数');
    const form = adminProductForm.safeParse({
      spu,
      name,
      categoryIds: categories.split(/[,，]/).map((c) => c.trim()),
      imageUrl,
      unitName: unitName || undefined,
      subtitle: subtitle || undefined,
      barCode: barCode || undefined,
      freightMode: shippingTemplateId ? 'template' : 'free',
      shippingTemplateId: shippingTemplateId || undefined,
      status: 'draft',
      skus: [
        {
          specValues: {},
          price: normaliseMoney(price),
          stock: Number(stock),
          originalPrice: normaliseMoney(originalPrice),
          cost: normaliseMoney(cost),
          isDefault: true,
        },
      ],
    });
    if (!form.success) {
      const issue = form.error.issues[0];
      const fields: Record<string, string> = {
        categoryIds: '分类ID',
        spu: '商品编码',
        imageUrl: '主图地址',
        name: '商品名称',
        shippingTemplateId: '运费模板ID',
        skus: '价格或库存',
        barCode: '条形码',
        unitName: '单位',
        subtitle: '副标题',
      };
      return fail(
        issue?.message === '售价不能高于原价'
          ? issue.message
          : '请检查' + (fields[String(issue?.path[0])] ?? '商品信息'),
      );
    }
    rows.push({ line, name, body: form.data });
  });
  return rows;
}
