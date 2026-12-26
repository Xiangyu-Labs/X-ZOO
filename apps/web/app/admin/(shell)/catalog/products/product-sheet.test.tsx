import { it, expect } from 'vitest';
import { Workbook } from 'exceljs';
import { parseSheet, template } from './product-sheet';

it('round-trips the Excel template and validates every draft before import', async () => {
  const book = await new Workbook().xlsx.load(await template());
  const sheet = book.worksheets[0]!;
  const row = [
    '00001',
    '茶杯',
    '21，22',
    '/uploads/cup.png',
    1.1,
    0,
    '12',
    '0.03',
    '件',
    '新品',
    '001234',
  ];
  sheet.addRow(row);
  sheet.addRow(row);
  sheet.addRow(['02', ...row.slice(1, 4), 1.111, 2]);
  sheet.addRow(['03', ...row.slice(1, 4), { formula: '1+1', result: 2 }, 3]);
  const [first, second, third, fourth] = parseSheet(sheet);
  expect(first?.body).toMatchObject({
    spu: '00001',
    barCode: '001234',
    categoryIds: ['21', '22'],
    status: 'draft',
    skus: [{ price: '1.10', stock: 0, originalPrice: '12.00', cost: '0.03' }],
  });
  expect(second?.issue).toContain('重复');
  expect(third?.issue).toContain('金额');
  expect(fourth?.issue).toContain('公式');
});
