"use client";

import { ReactNode } from "react";

type TabProps = {
  active?: boolean;
  onClick?: () => void;
  children: ReactNode;
};

/// Small uppercase tab. Active tab gains a white underline. No brand colour.
export function Tab({ active = false, onClick, children }: TabProps) {
  return (
    <div
      onClick={onClick}
      className={`py-3 mr-8 cursor-pointer text-xs uppercase tracking-label border-b mb-[-1px] transition-colors ${
        active
          ? "text-text border-text"
          : "text-muted border-transparent hover:text-text"
      }`}
    >
      {children}
    </div>
  );
}

type TabsProps = {
  children: ReactNode;
};

export function Tabs({ children }: TabsProps) {
  return (
    <div className="flex border-b border-border mb-6">{children}</div>
  );
}
