import { ReactNode } from "react";

type RowProps = {
  label: ReactNode;
  value: ReactNode;
  className?: string;
};

export function Row({ label, value, className = "" }: RowProps) {
  return (
    <div className={`flex justify-between text-sm py-1 ${className}`}>
      <span className="text-muted">{label}</span>
      <span className="mono">{value}</span>
    </div>
  );
}
