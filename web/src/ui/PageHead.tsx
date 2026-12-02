import type { ReactNode } from "react";
import { BRAND } from "../lib/brand.tsx";

/**
 * The head of every inner page, in the front page's language: a HUD line, a label, a huge title with an
 * optional second line in the gradient, a short description, and room on the right for actions or numbers.
 */
export function PageHead({
  slug,
  label,
  title,
  accent,
  sub,
  children,
  compact,
}: {
  slug: string;
  label: string;
  title: ReactNode;
  accent?: ReactNode;
  sub?: ReactNode;
  children?: ReactNode;
  /** a working page (a form, a list): smaller title, so the tool starts above the fold */
  compact?: boolean;
}) {
  return (
    <header className={`pg-head${compact ? " compact" : ""}`}>
      <div className="pg-hud rm-code" aria-hidden="true">
        <span>
          sys://{BRAND.name.toLowerCase()}/{slug}
        </span>
        <span>
          <i className="rm-live" /> Elysium 99901 · HyperEVM 999
        </span>
      </div>
      {!compact && !children && (
        <span className="pg-glyph" aria-hidden="true">
          <svg viewBox="0 0 64 64">
            <path d="M10 22V14a4 4 0 0 1 4-4h36a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4h-8" fill="none" stroke="currentColor" strokeWidth="1.2" />
            <path d="M22 54h-8a4 4 0 0 1-4-4v-8" fill="none" stroke="currentColor" strokeWidth="1.2" />
            <rect x="23" y="23" width="18" height="18" rx="2" fill="rgb(140 247 222 / 0.12)" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </span>
      )}
      <div className="pg-head-in">
        <div>
          <span className="pg-idx">{label}</span>
          <h1>
            {title}
            {accent && <span className="g">{accent}</span>}
          </h1>
          {sub && <p>{sub}</p>}
        </div>
        {children && <div className="pg-aside">{children}</div>}
      </div>
    </header>
  );
}
