import React, { useState, useEffect } from 'react';

interface SafeNumberInputProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  max?: number;
  step?: string | number;
  integer?: boolean;
  ariaLabel: string;
  className?: string;
}

/**
 * Buffered numeric input that avoids snapping back to a fallback value
 * mid-keystroke while the user clears digits or enters decimals/zeros.
 */
export const SafeNumberInput: React.FC<SafeNumberInputProps> = ({
  value,
  onCommit,
  min,
  max,
  step = 'any',
  integer = false,
  ariaLabel,
  className = 'w-full bg-slate-800 border border-slate-700 rounded p-1.5 text-slate-100',
}) => {
  const [text, setText] = useState<string>(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(String(value));
    }
  }, [value, focused]);

  const parseValid = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') return null;
    const parsed = integer ? parseInt(trimmed, 10) : parseFloat(trimmed);
    if (!Number.isFinite(parsed)) return null;
    let clamped = parsed;
    if (min !== undefined && clamped < min) clamped = min;
    if (max !== undefined && clamped > max) clamped = max;
    return clamped;
  };

  return (
    <input
      type="number"
      step={step}
      min={min}
      max={max}
      value={text}
      aria-label={ariaLabel}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const valid = parseValid(raw);
        if (valid !== null && valid === (integer ? parseInt(raw.trim(), 10) : parseFloat(raw.trim()))) {
          onCommit(valid);
        }
      }}
      onBlur={() => {
        setFocused(false);
        const valid = parseValid(text);
        if (valid !== null) {
          onCommit(valid);
          setText(String(valid));
        } else {
          setText(String(value));
        }
      }}
      className={className}
    />
  );
};
