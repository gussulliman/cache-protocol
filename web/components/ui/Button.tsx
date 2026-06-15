import { ButtonHTMLAttributes, ReactNode } from "react";

type Variant = "primary" | "secondary" | "ghost";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  children: ReactNode;
};

/// Puttowork-aligned buttons: pure black/white, hairline borders, Bebas Neue
/// labels. `primary` is a filled white-on-black CTA; `secondary` is a
/// bordered ghost that brightens on hover; `ghost` strips everything.
const variantClasses: Record<Variant, string> = {
  primary:
    "bg-text text-bg border-text hover:opacity-90",
  secondary:
    "bg-transparent border-border text-text hover:border-border-hover",
  ghost:
    "bg-transparent border-transparent text-muted hover:text-text",
};

export function Button({
  variant = "primary",
  className = "",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      className={`
        block w-full py-[14px] px-4 rounded-input
        font-display text-xl tracking-label uppercase
        cursor-pointer border text-center
        transition-[opacity,border-color,color] disabled:opacity-40 disabled:cursor-not-allowed
        ${variantClasses[variant]} ${className}
      `}
    >
      {children}
    </button>
  );
}
