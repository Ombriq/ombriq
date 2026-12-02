import type { ReactNode } from "react";
import { Link } from "./ui.tsx";

/**
 * The two action buttons every page shares, in the site's own style (the front page's .h3-btn):
 * KeyButton is the primary action (mint, with a ↵ key), SlotButton the quiet secondary one.
 * Labels written in capitals by older pages are set in sentence case here.
 */

const sentence = (c: ReactNode): ReactNode => {
  if (typeof c !== "string" || c !== c.toUpperCase() || !/[A-Z]/.test(c)) return c;
  const s = c.toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export function KeyButton({
  to,
  onClick,
  children,
  type = "button",
  disabled,
  tone = "green",
  block,
}: {
  to?: string;
  onClick?: () => void;
  children: ReactNode;
  /** kept for older callers; the key always shows ↵ */
  glyph?: string;
  type?: "button" | "submit";
  disabled?: boolean;
  tone?: "green" | "red";
  /** stretch to the container width */
  block?: boolean;
}) {
  const cls = `h3-btn ${tone === "red" ? "danger" : "primary"}${block ? " block" : ""}`;
  const inner = (
    <>
      <span>{sentence(children)}</span>
      <kbd aria-hidden="true">↵</kbd>
    </>
  );
  if (to) {
    return (
      <Link to={to} className={cls}>
        {inner}
      </Link>
    );
  }
  return (
    <button type={type} className={cls} onClick={onClick} disabled={disabled}>
      {inner}
    </button>
  );
}

export function SlotButton({ to, onClick, children }: { to?: string; onClick?: () => void; children: ReactNode; arrow?: string }) {
  if (to) {
    return (
      <Link to={to} className="h3-btn">
        {sentence(children)}
      </Link>
    );
  }
  return (
    <button type="button" className="h3-btn" onClick={onClick}>
      {sentence(children)}
    </button>
  );
}
