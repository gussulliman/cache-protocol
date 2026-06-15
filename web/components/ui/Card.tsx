import { ReactNode } from "react";

/// In the puttowork-aligned look, "cards" are no longer panels — there is no
/// surface colour and no rounded border. Sections are vertical strips
/// separated by a thin top border that the parent (page.tsx) supplies via
/// the `<Section>` wrapper. `Card` is retained as a thin passthrough so
/// existing consumers don't have to be rewired, but it now adds nothing
/// visual beyond optional padding-class forwarding.
///
/// New code should prefer `<Section>` directly.
type CardProps = {
  children: ReactNode;
  className?: string;
};

export function Card({ children, className = "" }: CardProps) {
  return <div className={className}>{children}</div>;
}

type SectionProps = {
  children: ReactNode;
  /** Add a hairline top border + top spacing — the standard inter-section divider. */
  divider?: boolean;
  className?: string;
};

/// Vertical section block. Use `divider` to add the top hairline between
/// stacked sections (the very first section on a page omits it).
export function Section({ children, divider = true, className = "" }: SectionProps) {
  return (
    <section
      className={`${divider ? "border-t border-border pt-10 mt-10" : ""} ${className}`}
    >
      {children}
    </section>
  );
}

type CardHeadingProps = {
  children: ReactNode;
};

/// Small uppercase label used to title a section. Matches puttowork's
/// "small Space Grotesk uppercase + tracking" convention.
export function CardHeading({ children }: CardHeadingProps) {
  return (
    <h2 className="text-xs text-muted uppercase tracking-label mb-5 font-medium">
      {children}
    </h2>
  );
}
