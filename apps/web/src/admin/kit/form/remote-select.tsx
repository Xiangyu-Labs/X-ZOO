'use client';

import { useQuery } from '@tanstack/react-query';
import { Select, Spin } from 'antd';
import { useState, type CSSProperties, type ReactNode } from 'react';

import { useDebouncedValue } from '../use-debounced-value';
import { defined } from '../props';

export interface RemoteSelectOption {
  value: string;
  label: ReactNode;
}

export interface RemoteSelectProps {
  value?: string | string[] | undefined;
  onChange?: ((value: string | string[] | undefined) => void) | undefined;
  /**
   * The first page for a keyword. Called with `''` when the control opens (or
   * when it is mounted), then once per distinct typed keyword. A caller that
   * has the server's `keyword` query sends it; the page size is the caller's.
   */
  loadOptions: (keyword: string, signal?: AbortSignal) => Promise<readonly RemoteSelectOption[]>;
  /** Query identity, so two pickers on one page do not share results. */
  cacheKey: string;
  /**
   * Names for values that are already chosen but may fall outside the first
   * page — a list row's `labels` are such a source. Without it a selected value
   * the picker has never loaded shows as its raw id.
   */
  knownOptions?: readonly RemoteSelectOption[] | undefined;
  multiple?: boolean | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  /** `false` skips the request, for a control the viewer may not read. */
  active?: boolean | undefined;
  allowClear?: boolean | undefined;
  id?: string | undefined;
  'aria-label'?: string | undefined;
  'data-testid'?: string | undefined;
  style?: CSSProperties | undefined;
}

type SavedOption = { option: RemoteSelectOption; at: number };
/** Bound memory by the selection. A cached older page cannot undo a rename. */
export function rememberSelection(
  previous: ReadonlyMap<string, SavedOption>,
  ids: readonly string[],
  known: readonly RemoteSelectOption[],
  page: readonly RemoteSelectOption[],
  at: number,
) {
  const next = new Map<string, SavedOption>();
  const wanted = new Set(ids);
  for (const id of wanted) {
    const old = previous.get(id);
    if (old) next.set(id, old);
  }
  for (const option of known)
    if (wanted.has(option.value) && !next.get(option.value)?.at)
      next.set(option.value, { option, at: 0 });
  for (const option of page) {
    if (wanted.has(option.value) && at >= (next.get(option.value)?.at ?? 0))
      next.set(option.value, { option, at });
  }
  if (
    next.size === previous.size &&
    [...next].every(
      ([key, v]) => previous.get(key)?.at === v.at && previous.get(key)?.option === v.option,
    )
  )
    return previous;
  return next;
}

/**
 * A select whose options are searched on the server.
 *
 * The kit's plain `select` takes a fixed list, which silently truncates at
 * whatever page the page fetched: the 101st label cannot be chosen and there is
 * no sign that it exists. This control sends the typed keyword to the route
 * instead, and remembers only selected options so a multi-select's chosen
 * tags do not turn back into ids when the next search replaces the rows.
 *
 * `filterOption={false}` is deliberate: antd filtering the current page would
 * hide a server match the page does not contain.
 */
export function RemoteSelect({
  value,
  onChange,
  loadOptions,
  cacheKey,
  knownOptions,
  multiple = false,
  placeholder = '请选择',
  disabled,
  active = true,
  allowClear = true,
  id,
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
  style,
}: RemoteSelectProps) {
  const [keyword, setKeyword] = useState('');
  // A keystroke is not an HTTP call: defer until the input settles.
  const term = useDebouncedValue(keyword);
  const settling = keyword !== term;

  const query = useQuery({
    queryKey: ['kit.remoteSelect', cacheKey, term],
    queryFn: ({ signal }) => loadOptions(term, signal),
    enabled: active && !settling,
    gcTime: 30_000,
    staleTime: 30_000,
  });

  const loaded = active && !settling && !query.isError ? (query.data ?? []) : [];
  const selected = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const [cache, setCache] = useState<{ key: string; options: ReadonlyMap<string, SavedOption> }>(
    () => ({ key: cacheKey, options: new Map() }),
  );
  const remembered = rememberSelection(
    cache.key === cacheKey ? cache.options : new Map(),
    selected,
    knownOptions ?? [],
    loaded,
    query.dataUpdatedAt,
  );
  if (remembered !== cache.options) setCache({ key: cacheKey, options: remembered });
  const indexed = new Map(loaded.map((option) => [option.value, option]));
  for (const [key, entry] of remembered) indexed.set(key, entry.option);
  const options = [...indexed.values()];
  const loading = settling || query.isFetching;

  return (
    <Select
      {...defined({ id, disabled, style, 'aria-label': ariaLabel, 'data-testid': dataTestId })}
      allowClear={allowClear}
      showSearch
      filterOption={false}
      optionFilterProp="label"
      value={value as never}
      onChange={(next: unknown) => {
        if (Array.isArray(next)) onChange?.(next.map(String));
        else onChange?.(next === undefined || next === null ? undefined : String(next));
      }}
      onSearch={setKeyword}
      onOpenChange={(open) => {
        // The next open starts from the whole list, not the last search.
        if (!open) setKeyword('');
      }}
      loading={loading}
      options={options as never}
      placeholder={placeholder}
      notFoundContent={
        loading ? (
          <Spin size="small" />
        ) : query.isError ? (
          '加载失败，请重新输入以重试'
        ) : (
          '没有匹配的选项'
        )
      }
      {...(multiple ? { mode: 'multiple' as const } : {})}
    />
  );
}
