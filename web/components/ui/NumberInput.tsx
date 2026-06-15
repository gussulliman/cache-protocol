"use client";

import { ChangeEvent } from "react";

type NumberInputProps = {
  value: string;
  onChange?: (value: string) => void;
  symbol: string;
  onMax?: () => void;
  placeholder?: string;
};

/// Hairline-bordered number entry. No background; value rendered in Bebas
/// Neue at display size. The MAX chip is a small uppercase Space Grotesk
/// affordance — no brand colour.
export function NumberInput({
  value,
  onChange,
  symbol,
  onMax,
  placeholder = "0.0",
}: NumberInputProps) {
  return (
    <div className="border border-border focus-within:border-border-hover transition-colors rounded-input px-4 py-[14px] flex items-center justify-between bg-transparent">
      <input
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) =>
          onChange?.(e.target.value)
        }
        placeholder={placeholder}
        inputMode="decimal"
        className="bg-transparent border-0 outline-none text-text font-display text-3xl tabular w-full placeholder:text-faint leading-none"
      />
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onMax}
          className="text-2xs text-muted hover:text-text cursor-pointer px-2 py-1 border border-border hover:border-border-hover rounded-chip uppercase tracking-label transition-colors"
        >
          MAX
        </button>
        <span className="text-muted text-sm uppercase tracking-label">{symbol}</span>
      </div>
    </div>
  );
}
