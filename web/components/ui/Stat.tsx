import type { ReactNode } from "react";

type StatProps = {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  /** Currently unused (the puttowork palette only allows white display);
   *  kept so existing callsites that pass it don't have to be edited. */
  accent?: boolean;
};

/// Sparse stat cell. No background, no side borders — just a small uppercase
/// label, a big Bebas Neue value, and an optional muted delta line. The
/// containing grid spaces them out and (optionally) divides them with
/// hairline borders.
export function Stat({ label, value, delta }: StatProps) {
  return (
    <div className="py-4">
      <div className="text-2xs text-muted mb-2 uppercase tracking-label">
        {label}
      </div>
      <div className="font-display text-3xl text-text leading-none tabular">
        {value}
      </div>
      {delta ? (
        <div className="text-xs text-subtle mt-3 tabular">{delta}</div>
      ) : null}
    </div>
  );
}
