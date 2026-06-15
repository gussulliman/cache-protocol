type SkeletonProps = {
  /** CSS width — e.g. "80px", "6ch", "40%". Default "60px". */
  width?: string;
  /** CSS height. Default "1em" so it inherits the surrounding line-height. */
  height?: string;
  className?: string;
};

/// Inline pulsing placeholder used while a chain value is loading. Lives
/// inline so it can sit inside a Bebas Neue stat without breaking the line
/// height. Background uses the standard white-10 hairline tone.
export function Skeleton({ width = "60px", height = "1em", className = "" }: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block align-middle bg-border rounded-chip animate-pulse ${className}`}
      style={{ width, height }}
    />
  );
}
