'use client';

import { DeleteOutlined, EditOutlined, MergeCellsOutlined, PlusOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Table,
  Typography,
  message,
} from 'antd';
import { useEffect, useEffectEvent, useRef, useState, useDeferredValue } from 'react';
import { useQuery } from '@tanstack/react-query';
import { catalogAdminSkuMatrix } from '@shop/contracts/catalog/catalog.product.admin.contract';
import { catalogAdminParamTemplateList } from '@shop/contracts/catalog/catalog.taxonomy.admin.contract';
import type {
  ProductKind,
  ProductParam,
  ProductSkuInput,
  ProductSpecInput,
} from '@shop/contracts/catalog/schemas';

import { useRouteMutation } from '@/admin/api/hooks';
import { callRoute } from '@/admin/api/call-route';
import { useAssetPicker } from '@/admin/kit/asset/asset-picker';
import { MoneyInput } from '@/admin/kit/form/money-input';
import { isMoney, moneyToFen } from '@/admin/kit/money';
import { Thumbnail } from '@/admin/kit/thumbnail';

/**
 * The spec matrix half of the product editor.
 *
 * Three controls that live inside the one `ZodForm`, each an antd
 * `value`/`onChange` control so the form owns the data and the contract owns
 * the validation:
 *
 *  - `SpecEditor`   — the axes (颜色, 尺码) and their values
 *  - `SkuMatrixEditor` — one row per combination, with the prices and stock
 *  - `ParamEditor`  — the 商品参数 name/value pairs
 *
 * The combinations themselves are computed *server-side* (`/sku-matrix`), not
 * here: the cartesian product is part of what a SKU means, and two
 * implementations of it would eventually disagree about ordering and about
 * what `颜色=红` with a trailing space is.
 */

const EMPTY_SPECS: ProductSpecInput[] = [];
const EMPTY_SKUS: ProductSkuInput[] = [];

/** `{颜色:红, 尺码:XL}` → `红|XL`, in axis order. The SKU's identity. */
export function specTextOf(specValues: Record<string, string>, axes: readonly string[]): string {
  return axes.map((axis) => specValues[axis] ?? '').join('|');
}

/** Order-independent key, for matching a generated row to an existing SKU. */
function comboKey(specValues: Record<string, string>): string {
  return Object.keys(specValues)
    .sort()
    .map((key) => `${key}=${specValues[key]}`)
    .join('|');
}

/** A new row has no price yet: an empty box says 请填写售价 on save rather than selling at 0.00. */
/** 原价 below 售价, which saving refuses (售价不能高于原价): marked red while typing. */
function originalBelowPrice(row: ProductSkuInput): boolean {
  return (
    isMoney(row.price) &&
    isMoney(row.originalPrice) &&
    moneyToFen(row.originalPrice) < moneyToFen(row.price)
  );
}

export function blankSku(specValues: Record<string, string> = {}): ProductSkuInput {
  return {
    specValues,
    price: '',
    stock: 0,
    isDefault: false,
    isVisible: true,
    sortOrder: 0,
  };
}

// ---------------------------------------------------------------------------
// specs
// ---------------------------------------------------------------------------

export type SpecEdit = { axis: string; from: string; to?: string };

export function editSpecRows<T extends { specValues: Record<string, string> }>(
  rows: readonly T[],
  { axis, from, to }: SpecEdit,
): T[] {
  return rows.flatMap((row) => {
    if (row.specValues[axis] !== from) return [row];
    return to === undefined ? [] : [{ ...row, specValues: { ...row.specValues, [axis]: to } }];
  });
}

function ValueCell({
  axis,
  value,
  onEdit,
  disabled,
}: {
  axis: ProductSpecInput;
  value: string;
  onEdit: (edit: SpecEdit) => void;
  disabled: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null)
    return (
      <Button
        size="small"
        type="link"
        disabled={disabled}
        icon={<EditOutlined />}
        aria-label={`修改${axis.name}：${value}`}
        onClick={() => setDraft(value)}
      >
        {value}
      </Button>
    );
  return (
    <Input
      autoFocus
      size="small"
      maxLength={64}
      value={draft}
      disabled={disabled}
      aria-label={`新${axis.name}值`}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          setDraft(null);
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onBlur={() => {
        setDraft(null);
        const next = draft.trim();
        if (disabled || next === value) return;
        if (!next) {
          void message.warning('规格值不能为空');
          return;
        }
        if (axis.values.some((item) => item.value.trim() === next)) {
          void message.warning('规格值不能重复');
          return;
        }
        onEdit({ axis: axis.name, from: value, to: next });
      }}
    />
  );
}

export interface SpecEditorProps {
  onEditValue?: (edit: SpecEdit) => void;
  value?: ProductSpecInput[] | undefined;
  onChange?: ((value: ProductSpecInput[]) => void) | undefined;
  disabled?: boolean | undefined;
}

/**
 * The spec axes.
 *
 * Values are a tag input rather than a row of inputs: an operator types 红 红
 * 蓝 and the duplicate is swallowed by the control instead of coming back as a
 * 422. A value's own picture (`imageUrl`) is preserved across edits but not
 * editable here — the picture buyers actually see is the one on the SKU row
 * below, and two places to set it is how a red shirt ends up showing a blue
 * thumbnail.
 */
export function SpecEditor({ value, onChange, onEditValue, disabled = false }: SpecEditorProps) {
  const specs = value ?? EMPTY_SPECS;

  const patch = (index: number, next: ProductSpecInput): void => {
    onChange?.(specs.map((spec, i) => (i === index ? next : spec)));
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={8}>
      {specs.map((spec, index) => (
        <Card key={index} size="small" styles={{ body: { padding: 12 } }}>
          <Space align="end" style={{ width: '100%' }} size={8}>
            <Field label="规格名">
              <Input
                style={{ width: 160 }}
                value={spec.name}
                disabled={disabled}
                maxLength={64}
                placeholder="如：颜色"
                aria-label={`规格名 ${index + 1}`}
                onChange={(event) => patch(index, { ...spec, name: event.target.value })}
              />
            </Field>
            <Field label="规格值（每个值一行 SKU）">
              <Select
                style={{ minWidth: 360 }}
                mode="tags"
                disabled={disabled}
                value={spec.values.map((item) => item.value)}
                placeholder="如：粉色、紫色，输入后回车"
                aria-label={`规格值 ${index + 1}`}
                open={false}
                suffixIcon={null}
                onChange={(next: string[]) => {
                  // Deleting one tag only removes rows. Do it immediately: saving must
                  // not race a delayed matrix response or lose a surviving row's fields.
                  const removed = spec.values.filter((item) => !next.includes(item.value));
                  if (
                    onEditValue &&
                    spec.name &&
                    removed.length === 1 &&
                    next.length === spec.values.length - 1
                  ) {
                    onEditValue({ axis: spec.name, from: removed[0]!.value });
                    return;
                  }
                  patch(index, {
                    ...spec,
                    // Keep each value's picture when the value itself survives.
                    values: next.slice(0, 50).map((item) => {
                      const previous = spec.values.find((existing) => existing.value === item);
                      return previous ?? { value: item };
                    }),
                  });
                }}
              />
            </Field>
            <Button
              type="text"
              danger
              disabled={disabled}
              icon={<DeleteOutlined />}
              aria-label={`删除规格 ${index + 1}`}
              onClick={() => onChange?.(specs.filter((_, i) => i !== index))}
            />
          </Space>
        </Card>
      ))}

      <Button
        type="dashed"
        icon={<PlusOutlined />}
        disabled={disabled || specs.length >= 5}
        onClick={() => onChange?.([...specs, { name: '', values: [] }])}
      >
        添加规格项
      </Button>
    </Space>
  );
}

// ---------------------------------------------------------------------------
// SKU matrix
// ---------------------------------------------------------------------------

/**
 * The SKU controls sit inside one form field, and antd paints every input of a field in error
 * red: one empty 售价 turned the whole table red. Inside this the inputs keep their own status,
 * and `useEmptyPriceStatus` marks just the boxes that need filling.
 */
function OwnStatus({ children }: { children: React.ReactNode }) {
  return (
    <Form.Item noStyle validateStatus="">
      {children}
    </Form.Item>
  );
}

/** 'error' for an empty 售价 once the field has reported an error, so the box to fill shows. */
function useEmptyPriceStatus(): (price: string) => 'error' | undefined {
  const { status } = Form.Item.useStatus();
  return (price) => (status === 'error' && price === '' ? 'error' : undefined);
}

/** Every item named and holding a value: the combinations can be built. */
function specsComplete(specs: readonly ProductSpecInput[]): boolean {
  return (
    specs.length > 0 && specs.every((spec) => spec.name.trim() !== '' && spec.values.length > 0)
  );
}

/** What the combinations depend on; a change here is a change of rows. */
function specsKeyOf(specs: readonly ProductSpecInput[]): string {
  return JSON.stringify(specs.map((spec) => [spec.name, spec.values.map((item) => item.value)]));
}

/**
 * The rows are already the combinations of these items: one row per combination, each naming
 * a value of every item and nothing else. A product opened for editing, or a table just rebuilt,
 * needs nothing done.
 */
export function rowsMatchSpecs(
  rows: readonly ProductSkuInput[],
  specs: readonly ProductSpecInput[],
): boolean {
  const count = specs.reduce((product, spec) => product * spec.values.length, 1);
  if (rows.length !== count) return false;
  const combos = new Set(rows.map((row) => comboKey(row.specValues)));
  if (combos.size !== count) return false;
  return rows.every(
    (row) =>
      Object.keys(row.specValues).length === specs.length &&
      specs.every((spec) => spec.values.some((item) => item.value === row.specValues[spec.name])),
  );
}

/**
 * Two or more items with one value each: each variant was written as an item of its own
 * (「…粉色」「…紫色」 as names, a barcode as the value). Items combine, so that is one SKU, not
 * one per variant.
 */
export function singleValueSpecs(specs: readonly ProductSpecInput[]): boolean {
  return (
    specs.length >= 2 && specs.every((spec) => spec.name.trim() !== '' && spec.values.length === 1)
  );
}

const MERGED_AXIS = '款式';
const BAR_CODE = /^\d{8,14}$/;

/**
 * The items' names as the values of one 款式 item — a row per variant. A value that reads as a
 * barcode (8–14 digits) is what the operator meant as that variant's 条码, so it seeds the row.
 */
export function mergeSingleValueSpecs(specs: readonly ProductSpecInput[]): {
  specs: ProductSpecInput[];
  seed: Map<string, Partial<ProductSkuInput>>;
} {
  const seed = new Map<string, Partial<ProductSkuInput>>();
  for (const spec of specs) {
    const only = spec.values[0]?.value.trim() ?? '';
    if (BAR_CODE.test(only))
      seed.set(comboKey({ [MERGED_AXIS]: spec.name.trim() }), { barCode: only });
  }
  return {
    specs: [{ name: MERGED_AXIS, values: specs.map((spec) => ({ value: spec.name.trim() })) }],
    seed,
  };
}

export interface SkuMatrixEditorProps {
  onEditValue?: (edit: SpecEdit) => void;
  value?: ProductSkuInput[] | undefined;
  onChange?: ((value: ProductSkuInput[]) => void) | undefined;
  /** Replaces the spec items, for 合并为一个规格项. Without it the hint has no button. */
  onSpecsChange?: ((specs: ProductSpecInput[]) => void) | undefined;
  specs: readonly ProductSpecInput[];
  specMode: boolean;
  kind: ProductKind;
  disabled?: boolean | undefined;
  /** `false` for a role the server hides 成本价 from: no column rather than an empty one. */
  showCost?: boolean | undefined;
}

export function SkuMatrixEditor({
  value,
  onChange,
  onSpecsChange,
  onEditValue,
  specs,
  specMode,
  kind,
  disabled = false,
  showCost = true,
}: SkuMatrixEditorProps) {
  const rows = value ?? EMPTY_SKUS;
  const axes = specs.map((spec) => spec.name).filter(Boolean);
  const cardStock = kind === 'virtual_card';

  const [fillPrice, setFillPrice] = useState<string | undefined>(undefined);
  const [fillStock, setFillStock] = useState<number | null>(null);

  const generate = useRouteMutation(catalogAdminSkuMatrix, { presentError: true });
  const picker = useAssetPicker();
  const priceStatus = useEmptyPriceStatus();

  // The rows as they are when the server answers, not when the request went out.
  const latestRows = useRef(rows);
  const latestSpecs = useRef(specs);
  useEffect(() => {
    latestRows.current = rows;
    latestSpecs.current = specs;
  });

  const patch = (index: number, changes: Partial<ProductSkuInput>): void => {
    onChange?.(rows.map((row, i) => (i === index ? { ...row, ...changes } : row)));
  };

  /**
   * Regenerate the combinations, carrying every existing row's numbers across
   * by its spec combination. Adding 蓝 to 颜色 must not reset the price of 红.
   * `seed` fills in a new row (the 条码 a merge carried over).
   */
  const regenerate = (
    target: readonly ProductSpecInput[] = specs,
    { quiet = false, seed }: { quiet?: boolean; seed?: Map<string, Partial<ProductSkuInput>> } = {},
  ): void => {
    if (!specsComplete(target)) {
      if (!quiet) void message.warning('请先填写完整的规格项和规格值');
      return;
    }
    generate.mutate(
      { body: { specs: target.map((spec) => ({ name: spec.name, values: spec.values })) } },
      {
        onSuccess: (result) => {
          if (specsKeyOf(target) !== specsKeyOf(latestSpecs.current)) return;
          const existing = new Map(
            latestRows.current.map((row) => [comboKey(row.specValues), row]),
          );
          const next = result.rows.map((row, index) => {
            const key = comboKey(row.specValues);
            const previous = existing.get(key);
            return previous
              ? { ...previous, specValues: row.specValues }
              : { ...blankSku(row.specValues), ...seed?.get(key), sortOrder: index };
          });
          if (!next.some((row) => row.isDefault) && next[0])
            next[0] = { ...next[0], isDefault: true };
          onChange?.(next);
          if (!quiet) void message.success(`已生成 ${next.length} 条规格`);
        },
      },
    );
  };

  // The rows follow the spec items a moment after the last keystroke; a product opened for
  // editing keeps the rows it was saved with.
  const specsKey = specsKeyOf(specs);
  // A timer from the previous render can fire before passive effects replace
  // the refs. Compare rows and axes from the same commit, and ignore stale timers.
  const followSpecs = useEffectEvent((scheduledKey: string) => {
    if (specMode && !disabled && scheduledKey === specsKey && !rowsMatchSpecs(rows, specs))
      regenerate(specs, { quiet: true });
  });
  useEffect(() => {
    if (!specMode || disabled) return;
    const timer = setTimeout(() => followSpecs(specsKey), 400);
    return () => clearTimeout(timer);
  }, [specMode, disabled, specsKey]);

  const mergeSpecs = (): void => {
    const merged = mergeSingleValueSpecs(specs);
    onSpecsChange?.(merged.specs);
    regenerate(merged.specs, { seed: merged.seed });
  };

  const pickImage = async (index: number): Promise<void> => {
    const [asset] = await picker.pick({ multiple: false });
    if (asset) patch(index, { imageUrl: asset.url });
  };

  const applyFill = (): void => {
    if (fillPrice === undefined && fillStock === null) return;
    onChange?.(
      rows.map((row) => ({
        ...row,
        ...(fillPrice !== undefined ? { price: fillPrice } : {}),
        ...(fillStock !== null && !cardStock ? { stock: fillStock } : {}),
      })),
    );
  };

  if (!specMode) {
    const row = rows[0] ?? blankSku();
    return (
      <OwnStatus>
        <Card size="small" styles={{ body: { padding: 12 } }}>
          <SingleSkuFields
            row={row}
            disabled={disabled}
            cardStock={cardStock}
            showCost={showCost}
            priceStatus={priceStatus(row.price)}
            onChange={(changes) =>
              onChange?.([{ ...row, ...changes, specValues: {}, isDefault: true }])
            }
          />
        </Card>
      </OwnStatus>
    );
  }

  return (
    <OwnStatus>
      <Space direction="vertical" style={{ width: '100%' }} size={8}>
        <Space wrap>
          <Button onClick={() => regenerate()} loading={generate.isPending} disabled={disabled}>
            重新生成
          </Button>
          <Typography.Text type="secondary">批量填充：</Typography.Text>
          <MoneyInput
            value={fillPrice}
            onChange={setFillPrice}
            placeholder="售价"
            size="small"
            style={{ width: 120 }}
          />
          {cardStock ? null : (
            <InputNumber
              value={fillStock}
              onChange={setFillStock}
              placeholder="库存"
              size="small"
              min={0}
              aria-label="批量库存"
            />
          )}
          <Button size="small" onClick={applyFill} disabled={disabled}>
            应用
          </Button>
        </Space>

        {singleValueSpecs(specs) ? (
          <Alert
            type="warning"
            showIcon
            message={`现在只会生成 1 个 SKU：${specs.length} 个规格项各只有一个值，规格项之间是相互组合的`}
            description={`如果「${specs.map((spec) => spec.name.trim()).join('」「')}」是同一商品的不同款式，应写成同一个规格项的 ${specs.length} 个值，每个值一行，各自填图片和售价。合并后，像条码的规格值会填进对应行的「条码」。`}
            action={
              onSpecsChange && !disabled ? (
                <Button size="small" icon={<MergeCellsOutlined />} onClick={mergeSpecs}>
                  合并为一个规格项
                </Button>
              ) : undefined
            }
          />
        ) : null}

        {cardStock ? (
          <Alert
            type="info"
            showIcon
            message="卡密商品的库存等于已导入卡密的数量，保存时不会写入这里填的数字。"
          />
        ) : null}

        <Table<ProductSkuInput>
          size="small"
          rowKey={(row) => specTextOf(row.specValues, axes) || 'single'}
          dataSource={rows}
          pagination={false}
          scroll={{ x: 1200 }}
          locale={{ emptyText: '填好上面的规格名和规格值，这里会列出每个组合' }}
          columns={[
            ...axes.map((axis) => ({
              title: axis,
              key: `axis:${axis}`,
              width: 100,
              render: (_value: unknown, row: ProductSkuInput) => {
                const value = row.specValues[axis];
                const spec = specs.find((item) => item.name === axis);
                return onEditValue &&
                  spec &&
                  value &&
                  spec.values.some((item) => item.value === value) ? (
                  <ValueCell value={value} axis={spec} onEdit={onEditValue} disabled={disabled} />
                ) : (
                  (value ?? '—')
                );
              },
            })),
            {
              title: '图片',
              key: 'imageUrl',
              width: 160,
              render: (_value: unknown, row: ProductSkuInput, index: number) =>
                row.imageUrl ? (
                  <Space size={4}>
                    <Thumbnail src={row.imageUrl} size={40} />
                    <Space direction="vertical" size={0}>
                      <Button
                        type="link"
                        size="small"
                        disabled={disabled}
                        aria-label={`更换规格图片 ${index + 1}`}
                        onClick={() => pickImage(index)}
                      >
                        更换
                      </Button>
                      <Button
                        type="link"
                        size="small"
                        danger
                        disabled={disabled}
                        aria-label={`清除规格图片 ${index + 1}`}
                        onClick={() => patch(index, { imageUrl: undefined })}
                      >
                        清除
                      </Button>
                    </Space>
                  </Space>
                ) : (
                  <Button
                    size="small"
                    type="dashed"
                    icon={<PlusOutlined />}
                    disabled={disabled}
                    aria-label={`选择规格图片 ${index + 1}`}
                    onClick={() => pickImage(index)}
                  >
                    选图
                  </Button>
                ),
            },
            {
              title: '售价',
              key: 'price',
              width: 120,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <MoneyInput
                  size="small"
                  value={row.price}
                  disabled={disabled}
                  aria-label={`售价 ${index + 1}`}
                  status={priceStatus(row.price)}
                  placeholder="请填写"
                  onChange={(next) => patch(index, { price: next ?? '' })}
                />
              ),
            },
            {
              title: '原价',
              key: 'originalPrice',
              width: 120,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <MoneyInput
                  size="small"
                  value={row.originalPrice}
                  disabled={disabled}
                  aria-label={`原价 ${index + 1}`}
                  status={originalBelowPrice(row) ? 'error' : undefined}
                  onChange={(next) => patch(index, { originalPrice: next })}
                />
              ),
            },
            ...(showCost
              ? [
                  {
                    title: '成本价',
                    key: 'cost',
                    width: 120,
                    render: (_value: unknown, row: ProductSkuInput, index: number) => (
                      <MoneyInput
                        size="small"
                        value={row.cost}
                        disabled={disabled}
                        onChange={(next) => patch(index, { cost: next })}
                      />
                    ),
                  },
                ]
              : []),
            {
              title: '库存',
              key: 'stock',
              width: 100,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <InputNumber
                  size="small"
                  min={0}
                  value={row.stock}
                  disabled={disabled || cardStock}
                  aria-label={`库存 ${index + 1}`}
                  onChange={(next) => patch(index, { stock: next ?? 0 })}
                />
              ),
            },
            {
              title: '规格编码',
              key: 'skuCode',
              width: 140,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Input
                  size="small"
                  value={row.skuCode ?? ''}
                  // A saved SKU keeps its code (orders and exports refer to it);
                  // only a new combination takes one.
                  disabled={disabled || isSavedSku(row)}
                  title={isSavedSku(row) ? SAVED_CODE_HINT : undefined}
                  placeholder="留空自动生成"
                  aria-label={`规格编码 ${index + 1}`}
                  onChange={(event) => patch(index, { skuCode: event.target.value || undefined })}
                />
              ),
            },
            {
              title: '条码',
              key: 'barCode',
              width: 140,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Input
                  size="small"
                  value={row.barCode ?? ''}
                  disabled={disabled}
                  aria-label={`条码 ${index + 1}`}
                  onChange={(event) => patch(index, { barCode: event.target.value || undefined })}
                />
              ),
            },
            {
              title: '重量(kg)',
              key: 'weight',
              width: 110,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Input
                  size="small"
                  value={row.weight ?? ''}
                  disabled={disabled}
                  inputMode="decimal"
                  aria-label={`重量 ${index + 1}`}
                  onChange={(event) => patch(index, { weight: event.target.value || undefined })}
                />
              ),
            },
            {
              title: '体积(m³)',
              key: 'volume',
              width: 110,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Input
                  size="small"
                  value={row.volume ?? ''}
                  disabled={disabled}
                  inputMode="decimal"
                  aria-label={`体积 ${index + 1}`}
                  onChange={(event) => patch(index, { volume: event.target.value || undefined })}
                />
              ),
            },
            {
              title: '默认',
              key: 'isDefault',
              width: 70,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Checkbox
                  checked={row.isDefault}
                  disabled={disabled}
                  aria-label={`默认规格 ${index + 1}`}
                  // Exactly one default, enforced here rather than left to the
                  // contract's 422: clicking a second one moves it.
                  onChange={(event) =>
                    onChange?.(
                      rows.map((item, i) => ({
                        ...item,
                        isDefault: event.target.checked && i === index,
                      })),
                    )
                  }
                />
              ),
            },
            {
              title: '显示',
              key: 'isVisible',
              width: 70,
              render: (_value: unknown, row: ProductSkuInput, index: number) => (
                <Checkbox
                  checked={row.isVisible}
                  disabled={disabled}
                  aria-label={`显示规格 ${index + 1}`}
                  onChange={(event) => patch(index, { isVisible: event.target.checked })}
                />
              ),
            },
          ]}
        />
        {picker.holder}
      </Space>
    </OwnStatus>
  );
}

function SingleSkuFields({
  row,
  onChange,
  disabled,
  cardStock,
  showCost,
  priceStatus,
}: {
  row: ProductSkuInput;
  onChange: (changes: Partial<ProductSkuInput>) => void;
  disabled: boolean;
  cardStock: boolean;
  showCost: boolean;
  priceStatus: 'error' | undefined;
}) {
  return (
    <Space wrap size={12}>
      <Field label="售价">
        <MoneyInput
          value={row.price}
          disabled={disabled}
          style={{ width: 120 }}
          aria-label="售价"
          status={priceStatus}
          placeholder="请填写"
          onChange={(next) => onChange({ price: next ?? '' })}
        />
      </Field>
      <Field label="原价">
        <MoneyInput
          value={row.originalPrice}
          disabled={disabled}
          style={{ width: 120 }}
          onChange={(next) => onChange({ originalPrice: next })}
        />
      </Field>
      {showCost ? (
        <Field label="成本价">
          <MoneyInput
            value={row.cost}
            disabled={disabled}
            style={{ width: 120 }}
            onChange={(next) => onChange({ cost: next })}
          />
        </Field>
      ) : null}
      <Field label="库存">
        <InputNumber
          min={0}
          value={row.stock}
          disabled={disabled || cardStock}
          aria-label="库存"
          onChange={(next) => onChange({ stock: next ?? 0 })}
        />
      </Field>
      <Field label="规格编码">
        <Input
          value={row.skuCode ?? ''}
          disabled={disabled || isSavedSku(row)}
          title={isSavedSku(row) ? SAVED_CODE_HINT : undefined}
          style={{ width: 160 }}
          placeholder="留空自动生成"
          aria-label="规格编码"
          onChange={(event) => onChange({ skuCode: event.target.value || undefined })}
        />
      </Field>
      <Field label="条码">
        <Input
          value={row.barCode ?? ''}
          disabled={disabled}
          style={{ width: 160 }}
          aria-label="条码"
          onChange={(event) => onChange({ barCode: event.target.value || undefined })}
        />
      </Field>
      <Field label="重量(kg)">
        <Input
          value={row.weight ?? ''}
          disabled={disabled}
          style={{ width: 100 }}
          inputMode="decimal"
          aria-label="重量"
          onChange={(event) => onChange({ weight: event.target.value || undefined })}
        />
      </Field>
      <Field label="体积(m³)">
        <Input
          value={row.volume ?? ''}
          disabled={disabled}
          style={{ width: 100 }}
          inputMode="decimal"
          aria-label="体积"
          onChange={(event) => onChange({ volume: event.target.value || undefined })}
        />
      </Field>
    </Space>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Space direction="vertical" size={2}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {label}
      </Typography.Text>
      {children}
    </Space>
  );
}

// ---------------------------------------------------------------------------
// params
// ---------------------------------------------------------------------------

export interface ParamEditorProps {
  value?: ProductParam[] | undefined;
  onChange?: ((value: ProductParam[]) => void) | undefined;
  /** 参数模板, for the one-click add. */
  templates: readonly { id: string; name: string; suggestedValues: string | null }[];
  disabled?: boolean | undefined;
}

/**
 * 商品参数.
 *
 * A template only *seeds* a row: name and value are copied onto the product, so
 * renaming the template next month does not silently rewrite the spec sheet of
 * every product that ever used it. `templateId` is kept for reporting only.
 */
export function ParamEditor({ value, onChange, templates, disabled = false }: ParamEditorProps) {
  const rows = value ?? [];
  // A template picker over a list that may exceed one page: typing searches the
  // route, and the first page stays for browsing until then.
  const [keyword, setKeyword] = useState('');
  const term = useDeferredValue(keyword);
  const search = useQuery({
    queryKey: ['catalog.paramTemplates.picker', term],
    queryFn: () =>
      callRoute(catalogAdminParamTemplateList, {
        query: {
          page: 1,
          pageSize: 50,
          isEnabled: 'true',
          ...(term === '' ? {} : { keyword: term }),
        },
      }),
    enabled: term !== '',
    staleTime: 30_000,
  });
  const matches = search.data?.items ?? [];
  const pickable = term === '' ? templates : matches;

  const patch = (index: number, changes: Partial<ProductParam>): void => {
    onChange?.(rows.map((row, i) => (i === index ? { ...row, ...changes } : row)));
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={8}>
      {rows.map((row, index) => {
        const template = templates.find((item) => item.id === row.templateId);
        const suggestions = (template?.suggestedValues ?? '')
          .split('\n')
          .map((item) => item.trim())
          .filter(Boolean);
        return (
          <Space key={index} align="start" size={8}>
            <Input
              style={{ width: 160 }}
              value={row.name}
              disabled={disabled}
              maxLength={64}
              placeholder="参数名"
              aria-label={`参数名 ${index + 1}`}
              onChange={(event) => patch(index, { name: event.target.value })}
            />
            {suggestions.length > 0 ? (
              <Select
                style={{ width: 320 }}
                mode="tags"
                maxCount={1}
                disabled={disabled}
                value={row.value ? [row.value] : []}
                options={suggestions.map((item) => ({ label: item, value: item }))}
                placeholder="参数值"
                aria-label={`参数值 ${index + 1}`}
                onChange={(next: string[]) => patch(index, { value: next[0] ?? '' })}
              />
            ) : (
              <Input
                style={{ width: 320 }}
                value={row.value}
                disabled={disabled}
                maxLength={255}
                placeholder="参数值"
                aria-label={`参数值 ${index + 1}`}
                onChange={(event) => patch(index, { value: event.target.value })}
              />
            )}
            <Button
              type="text"
              danger
              disabled={disabled}
              icon={<DeleteOutlined />}
              aria-label={`删除参数 ${index + 1}`}
              onClick={() => onChange?.(rows.filter((_, i) => i !== index))}
            />
          </Space>
        );
      })}

      <Space wrap>
        <Button
          type="dashed"
          icon={<PlusOutlined />}
          disabled={disabled || rows.length >= 50}
          onClick={() =>
            onChange?.([...rows, { name: '', value: '', templateId: null, sortOrder: rows.length }])
          }
        >
          添加参数
        </Button>
        <Select
          style={{ width: 260 }}
          disabled={disabled || (templates.length === 0 && pickable.length === 0)}
          value={null}
          showSearch
          filterOption={false}
          onSearch={setKeyword}
          onOpenChange={(open) => {
            if (!open) setKeyword('');
          }}
          placeholder="从参数模板添加"
          notFoundContent={search.isFetching ? null : '没有匹配的参数模板'}
          options={pickable.map((item) => ({ label: item.name, value: item.id }))}
          onChange={(templateId: string) => {
            const template = pickable.find((item) => item.id === templateId);
            if (!template) return;
            onChange?.([
              ...rows,
              { name: template.name, value: '', templateId, sortOrder: rows.length },
            ]);
          }}
        />
      </Space>
    </Space>
  );
}

const SAVED_CODE_HINT = '已保存的规格编码不能修改';

/**
 * A row that came from the server: `formValuesOf` gives it the stock the
 * operator is looking at. The server matches rows by spec combination and
 * never rewrites a saved SKU's code, so an editable box would be ignored.
 */
function isSavedSku(row: ProductSkuInput): boolean {
  return row.expectedStock !== undefined;
}
