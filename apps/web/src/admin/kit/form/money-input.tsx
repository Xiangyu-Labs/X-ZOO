'use client';

import { Input } from 'antd';
import { useState } from 'react';

import { normaliseMoney } from '../money';
import { defined } from '../props';

// Punctuation on its own is an unfinished amount, never a free item.
function amount(text: string): string | undefined {
  return /\d/.test(text) ? normaliseMoney(text) : undefined;
}

export interface MoneyInputProps {
  /** Decimal money string, e.g. `"12.00"`. `undefined` = empty. */
  value?: string | undefined;
  onChange?: (value: string | undefined) => void;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  /** Currency prefix. Default `¥`. */
  symbol?: string | undefined;
  /** Allow negative amounts (refund adjustments). Default `false`. */
  allowNegative?: boolean | undefined;
  size?: 'small' | 'middle' | 'large' | undefined;
  style?: React.CSSProperties | undefined;
  id?: string | undefined;
  /** The box's name for a control with no `<label>` of its own (a table cell). */
  'aria-label'?: string | undefined;
  status?: 'error' | 'warning' | undefined;
  onBlur?: (() => void) | undefined;
}

/**
 * Money input that is a *string* in and a *string* out — `"12.00"`, never a
 * float. The operator can type freely; the value is normalised to two decimals
 * on blur. No `Number` ever touches the amount.
 *
 * ```tsx
 * { kind: 'money', name: 'price', label: '售价' }
 * ```
 */
export function MoneyInput({
  value,
  onChange,
  placeholder = '0.00',
  disabled = false,
  symbol = '¥',
  allowNegative = false,
  size,
  style,
  id,
  'aria-label': ariaLabel,
  status,
  onBlur,
}: MoneyInputProps) {
  const [raw, setRaw] = useState(value ?? '');

  // Derived, not synchronised: while the operator's raw text still normalises to
  // the committed value we show the raw text (so `"12."` survives a keystroke);
  // when the value changes from outside (form reset, record loaded) the raw text
  // is simply no longer what we render. No effect, no cascading render.
  const text = amount(raw) === (value || undefined) ? raw : (value ?? '');

  const pattern = allowNegative ? /^-?\d*(\.\d{0,2})?$/ : /^\d*(\.\d{0,2})?$/;

  return (
    <Input
      {...defined({ id, size, style, status, 'aria-label': ariaLabel })}
      value={text}
      disabled={disabled}
      prefix={symbol}
      inputMode="decimal"
      placeholder={placeholder}
      onChange={(event) => {
        const next = event.target.value.trim();
        if (next !== '' && !pattern.test(next)) return;
        setRaw(next);
        // Backspacing from 12.30 through 12. must commit 12.00, not redisplay 12.30.
        onChange?.(amount(next));
      }}
      onBlur={() => {
        const normalised = amount(text);
        setRaw(normalised ?? '');
        onChange?.(normalised);
        onBlur?.();
      }}
    />
  );
}
